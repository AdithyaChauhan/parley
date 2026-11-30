// End-to-end encryption for 1:1 text (D43). Everything secret happens here, in
// the browser, with Web Crypto:
//   - Each login makes a key pair (ECDH P-256). The private half can't be read
//     out, even by this app, and lives only in this browser's IndexedDB. The
//     public half goes to the server, which gives it only to my direct-chat partners.
//   - Two people's keys agree on one shared secret (ECDH). HKDF turns it, with
//     the chat id, into that chat's AES-GCM key. Both sides get the same key.
//   - Each text gets a fresh random IV. The chat id, sender and client_msg_id
//     are bound in as extra data, so a ciphertext can't be moved to another
//     chat or passed off as someone else's.
// The server keeps only ciphertext. Everything that shows text (bubbles, the
// chat list, search's copy) gets the words from openMessage here, first.
//
// Like the search copy (D40), nothing here throws at the screen: if something
// fails, a message shows "Not readable on this device" or goes plain, and the
// server's checks (backend/app/keys/service.py) catch the rest.
import { api, ApiError } from "@/lib/api"
import type { ChatSummary, Encrypted, MessagePage, ServerMessage } from "@/features/chat/types"

const PREFIX = "parley-keys-"
const encoder = new TextEncoder()
// Names this use of the shared secret, so it can't be reused for anything else
const INFO = encoder.encode("parley e2ee v1")

// The server's exact words when it refuses a text (backend/app/keys/service.py)
const KEY_REPLACED = "Your key was replaced by a newer login"
const PARTNER_KEY_CHANGED = "Their key changed"
const ENCRYPTION_REQUIRED = "This chat is end-to-end encrypted"

type ServerKey = { id: string; user_id: string; public_key: string }
// keyId is null while the key is made but not on the server yet
type MyKey = { keyId: string | null; privateKey: CryptoKey; publicRaw: Uint8Array<ArrayBuffer> }
// "Ben's security code changed", written by this device (D43). It shows after message #afterSeq.
export type Notice = { chatId: string; afterSeq: number; name: string; time: number }

// starting = checking or making my key. ready = this browser holds my current key.
// replaced = a newer login holds it now. off = logged out, or this browser can't
// (Web Crypto needs https or localhost).
type KeyState = "starting" | "ready" | "replaced" | "off"

let userId: string | null = null
let database: Promise<IDBDatabase | null> | null = null
let mine: MyKey | null = null
let state: KeyState = "off"
// Done once my key is checked or made. Sealing and opening wait for it.
let ready: Promise<void> = Promise.resolve()
// Every step on my key runs after the one before, never two at once: a check
// in the middle of a log-in's publish would publish the same key twice
let keySteps: Promise<void> = Promise.resolve()
let notices: Notice[] = []
// Each direct chat: the partner, their name, and the newest number I know of
const chats = new Map<string, { partnerId: string; name: string; lastSeq: number }>()
// Partners' current keys, once fetched. null = they have none yet.
const current = new Map<string, ServerKey | null>()
// Public keys by id (old ones too), and each chat's AES key per partner key
const publicKeys = new Map<string, Promise<CryptoKey>>()
const chatKeys = new Map<string, Promise<CryptoKey>>()
// Key comparisons one at a time, so one change never gives two notices
let comparing: Promise<void> = Promise.resolve()

// Screens redraw when anything here changes (useEncryption.ts)
let version = 0
const listeners = new Set<() => void>()

function changed() {
  version += 1
  for (const listener of listeners) listener()
}

export function onKeysChanged(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function keysVersion() {
  return version
}

// --- Small helpers ---

function toBase64(bytes: Uint8Array) {
  let text = ""
  for (const byte of bytes) text += String.fromCharCode(byte)
  return btoa(text)
}

function fromBase64(text: string) {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0))
}

// Bound into every lock (D43): the same ciphertext in another chat, or claimed
// by another sender, won't open
function boundTo(chatId: string, senderId: string, clientMsgId: string) {
  return encoder.encode(`${chatId}|${senderId}|${clientMsgId}`)
}

// --- This browser's database: my key, partners' fingerprints, notices ---

function openDatabase(name: string): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(name, 1)
      request.onupgradeneeded = () => {
        request.result.createObjectStore("mine") // one row, "me"
        request.result.createObjectStore("seen") // partner id → their key's fingerprint
        request.result.createObjectStore("notices", { autoIncrement: true })
      }
      request.onerror = () => resolve(null)
      request.onsuccess = () => {
        const db = request.result
        // Logged out in another tab: it's waiting to remove this database
        db.onversionchange = () => db.close()
        resolve(db)
      }
    } catch {
      resolve(null)
    }
  })
}

// One request in one store. Undefined if the database is closed or refused.
async function inStore<T>(
  name: string,
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest,
): Promise<T | undefined> {
  const db = await database
  if (!db) return undefined
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(name, mode)
      const request = work(tx.objectStore(name))
      tx.oncomplete = () => resolve(request.result as T)
      tx.onerror = tx.onabort = () => resolve(undefined)
    } catch {
      resolve(undefined)
    }
  })
}

// --- My key ---

async function makeKey(): Promise<MyKey> {
  // false: the private key can never be read out of the browser (D43)
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"])
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  const key: MyKey = { keyId: null, privateKey: pair.privateKey, publicRaw }
  await inStore("mine", "readwrite", (store) => store.put(key, "me"))
  return key
}

// The public half to the server. It becomes my current key.
async function publish(key: MyKey) {
  const saved = await api<ServerKey>("/keys", { method: "POST", body: { public_key: toBase64(key.publicRaw) } })
  key.keyId = saved.id
  await inStore("mine", "readwrite", (store) => store.put(key, "me"))
}

function oneAtATime(step: () => Promise<void>) {
  const done = keySteps.then(step)
  keySteps = done.catch(() => {})
  return done
}

function setMine(key: MyKey | null, next: KeyState) {
  // A different key opens different chats: forget the old AES keys
  if (key?.keyId !== mine?.keyId) chatKeys.clear()
  mine = key
  state = next
  changed()
}

// A log-in: always a new key pair, which replaces the one on the server (D43)
async function newLogin() {
  const key = await makeKey()
  try {
    await publish(key)
    setMine(key, "ready")
  } catch {
    setMine(key, "starting") // the next check publishes it
  }
}

// Is this browser's key still my current one? Also on every reconnect, and when
// a "key" push says I published a new one (maybe from another browser).
async function checkMine() {
  const me = userId
  if (!me) return
  const saved = (await inStore<MyKey>("mine", "readonly", (store) => store.get("me"))) ?? null
  try {
    const { key } = await api<{ key: ServerKey | null }>(`/keys/${me}`)
    if (userId !== me) return
    if (saved && saved.keyId === null) {
      // Made at log-in, but it never reached the server
      await publish(saved)
      setMine(saved, "ready")
    } else if (saved && key?.id === saved.keyId) {
      setMine(saved, "ready")
    } else if (!saved && !key) {
      // Logged in before T41: this browser makes my first key
      const fresh = await makeKey()
      await publish(fresh)
      setMine(fresh, "ready")
    } else {
      // Another browser logged in after this one (one device per person, D43)
      setMine(saved, "replaced")
    }
  } catch {
    // Can't reach Parley: carry on with what's here. The next reconnect checks again.
    if (userId === me && state === "starting") setMine(saved, saved?.keyId ? "ready" : "starting")
  }
}

async function loadNotices() {
  const all = await inStore<Notice[]>("notices", "readonly", (store) => store.getAll())
  notices = all ?? []
  changed()
}

function reset() {
  userId = null
  database = null
  mine = null
  state = "off"
  ready = Promise.resolve()
  notices = []
  chats.clear()
  current.clear()
  publicKeys.clear()
  chatKeys.clear()
  changed()
}

// Start of a session. fresh = a log-in or sign-up just now, which makes a new
// key. A reload (logged in by the refresh cookie) keeps this browser's key.
export function startKeys(id: string, fresh: boolean) {
  if (!globalThis.crypto?.subtle || typeof indexedDB === "undefined") return // stays "off"
  if (userId === id && !fresh) return
  reset()
  keySteps = Promise.resolve()
  userId = id
  state = "starting"
  database = openDatabase(PREFIX + id)
  // Anyone else's leftovers go, like the search copy (D40)
  indexedDB
    .databases?.()
    .then((all) => {
      for (const { name } of all) if (name?.startsWith(PREFIX) && name !== PREFIX + id) indexedDB.deleteDatabase(name)
    })
    .catch(() => {})
  ready = oneAtATime(fresh ? newLogin : checkMine)
    .then(loadNotices)
    .catch(() => {})
}

// Log-out (or the session really ended): the private key is deleted, so
// nothing on this device can open my messages any more (D43)
export function eraseKeys() {
  const id = userId
  const closing = database
  reset()
  closing?.then((db) => db?.close())
  if (id) indexedDB.deleteDatabase(PREFIX + id)
}

// --- Partners' keys ---

// Who each direct chat is with, from the chat list
export function rememberChats(list: ChatSummary[]) {
  for (const chat of list) {
    if (chat.kind !== "direct" || !chat.other_user_id) continue
    const lastSeq = Math.max(chats.get(chat.id)?.lastSeq ?? 0, chat.last_seq)
    chats.set(chat.id, { partnerId: chat.other_user_id, name: chat.name, lastSeq })
  }
}

function importPublic(publicKey: string) {
  return crypto.subtle.importKey("raw", fromBase64(publicKey), { name: "ECDH", namedCurve: "P-256" }, false, [])
}

// Any public key by its id, also an old one: a message names the keys that lock it
function publicKey(keyId: string): Promise<CryptoKey> {
  let found = publicKeys.get(keyId)
  if (!found) {
    found = api<ServerKey>(`/keys/id/${keyId}`).then((key) => importPublic(key.public_key))
    found.catch(() => publicKeys.delete(keyId)) // a failed fetch is tried again next time
    publicKeys.set(keyId, found)
  }
  return found
}

// I remember each partner's key by its fingerprint. A different one means they
// logged in again, or someone swapped it: the chat says so. This device writes
// that note itself, and never takes the server's word for it (D43).
async function compare(partnerId: string, key: ServerKey) {
  const print = toBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", fromBase64(key.public_key))))
  const seen = await inStore<string>("seen", "readonly", (store) => store.get(partnerId))
  if (seen === print) return
  await inStore("seen", "readwrite", (store) => store.put(print, partnerId))
  if (seen === undefined) return // the first time: nothing to compare with
  for (const [chatId, chat] of chats) {
    if (chat.partnerId !== partnerId) continue
    const notice: Notice = { chatId, afterSeq: chat.lastSeq, name: chat.name, time: Date.now() }
    notices = [...notices, notice]
    await inStore("notices", "readwrite", (store) => store.add(notice))
  }
}

// Fetches on their way, so two screens asking at once share one request
const fetching = new Map<string, Promise<ServerKey | null>>()

// A partner's current key, fetched fresh from the server and compared
function fetchPartner(partnerId: string): Promise<ServerKey | null> {
  let found = fetching.get(partnerId)
  if (!found) {
    found = fetchPartnerNow(partnerId).finally(() => fetching.delete(partnerId))
    fetching.set(partnerId, found)
  }
  return found
}

async function fetchPartnerNow(partnerId: string): Promise<ServerKey | null> {
  const { key } = await api<{ key: ServerKey | null }>(`/keys/${partnerId}`)
  if (key) {
    if (!publicKeys.has(key.id)) publicKeys.set(key.id, importPublic(key.public_key))
    const done = comparing.then(() => compare(partnerId, key))
    comparing = done.catch(() => {})
    await done
  }
  current.set(partnerId, key)
  changed()
  return key
}

async function partnerKey(partnerId: string) {
  return current.has(partnerId) ? (current.get(partnerId) ?? null) : fetchPartner(partnerId)
}

// Look again now: the chat just opened, or a send was refused (D43)
export function checkPartner(partnerId: string) {
  return fetchPartner(partnerId).catch(() => null)
}

// A "key" push: someone published a new key. Me: maybe another browser logged
// in. A partner: fetch it and compare.
export function keyPublished(who: string) {
  if (who === userId) oneAtATime(checkMine)
  else if ([...chats.values()].some((chat) => chat.partnerId === who)) checkPartner(who)
}

// --- Locking and opening ---

// The chat's AES key between my key and one of theirs: ECDH, then HKDF with the
// chat id (D43). My private key and their public key give the same secret as
// their private key and my public key, so both sides get the same AES key.
function chatKey(chatId: string, theirKeyId: string): Promise<CryptoKey> {
  const id = `${chatId}|${theirKeyId}`
  let found = chatKeys.get(id)
  if (!found && mine) {
    const myPrivate = mine.privateKey
    found = (async () => {
      const secret = await crypto.subtle.deriveBits({ name: "ECDH", public: await publicKey(theirKeyId) }, myPrivate, 256)
      const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"])
      return crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: encoder.encode(chatId), info: INFO },
        base,
        { name: "AES-GCM", length: 256 },
        false, // can't be read out either
        ["encrypt", "decrypt"],
      )
    })()
    found.catch(() => chatKeys.delete(id))
    chatKeys.set(id, found)
  }
  if (!found) return Promise.reject(new Error("No key on this device"))
  return found
}

export type SealedText = { body: string } | { enc: Encrypted }

// A text on its way out: encrypted if both of us have keys, plain otherwise
// (a group, or a partner who hasn't logged in since T41). The server checks the
// same rule, so a wrong guess here is refused, not saved.
export async function sealText(chatId: string, clientMsgId: string, text: string): Promise<SealedText> {
  await ready
  const partnerId = chats.get(chatId)?.partnerId
  if (!partnerId || state !== "ready" || !mine?.keyId || !userId) return { body: text }
  const theirs = await partnerKey(partnerId)
  if (!theirs) return { body: text } // plain, and the chat says so
  const iv = crypto.getRandomValues(new Uint8Array(12)) // fresh for every text and every edit
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: boundTo(chatId, userId, clientMsgId) },
    await chatKey(chatId, theirs.id),
    encoder.encode(text),
  )
  return {
    enc: {
      ciphertext: toBase64(new Uint8Array(ciphertext)),
      iv: toBase64(iv),
      sender_key_id: mine.keyId,
      recipient_key_id: theirs.id,
    },
  }
}

// The words of an encrypted text, or null if this browser can't open it: it was
// locked for a key from another login, or it doesn't open (changed on the way).
async function openText(chatId: string, senderId: string, clientMsgId: string, enc: Encrypted) {
  await ready
  if (!mine?.keyId || !userId) return null
  const mySide = senderId === userId ? enc.sender_key_id : enc.recipient_key_id
  const theirSide = senderId === userId ? enc.recipient_key_id : enc.sender_key_id
  if (mySide !== mine.keyId) return null
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(enc.iv), additionalData: boundTo(chatId, senderId, clientMsgId) },
      await chatKey(chatId, theirSide),
      fromBase64(enc.ciphertext),
    )
    return new TextDecoder().decode(plain)
  } catch {
    return null
  }
}

// A message from the server, with any encrypted words opened into body. Its
// target (for an event) too. Every message passes through here before the
// screen or the search copy sees it.
export async function openMessage(message: ServerMessage): Promise<ServerMessage> {
  const chat = chats.get(message.chat_id)
  if (chat) chat.lastSeq = Math.max(chat.lastSeq, message.seq)
  const target = message.target && (await openMessage(message.target))
  if (!message.enc) return target === message.target ? message : { ...message, target }
  const body = await openText(message.chat_id, message.sender_id, message.client_msg_id, message.enc)
  return { ...message, target, body: body ?? "", unreadable: body === null }
}

export async function openPage(page: MessagePage): Promise<MessagePage> {
  return { ...page, messages: await Promise.all(page.messages.map(openMessage)) }
}

// The chat list, with each encrypted preview opened and cut like the server's (100 letters)
export async function openChats(list: ChatSummary[]): Promise<ChatSummary[]> {
  rememberChats(list)
  return Promise.all(
    list.map(async (chat) => {
      const last = chat.last_message
      if (!last?.enc) return chat
      const body = await openText(chat.id, last.sender_id, last.client_msg_id, last.enc)
      return { ...chat, last_message: { ...last, preview: (body ?? "").slice(0, 100), unreadable: body === null } }
    }),
  )
}

// --- What the screen needs ---

// What a send or edit's refusal means: "replaced" (this browser's key isn't mine
// any more), "recheck" (fetch the keys again and lock it again), or null.
export function keyRefusal(error: unknown) {
  if (!(error instanceof ApiError) || error.status !== 409) return null
  const detail = (error.body as { detail?: unknown } | null)?.detail
  if (detail === KEY_REPLACED) return "replaced"
  if (detail === PARTNER_KEY_CHANGED || detail === ENCRYPTION_REQUIRED) return "recheck"
  return null
}

export async function recheckKeys(chatId?: string) {
  await oneAtATime(checkMine)
  const partnerId = chatId && chats.get(chatId)?.partnerId
  if (partnerId) await checkPartner(partnerId)
}

// none = not a direct chat, or this browser can't encrypt. checking = still
// looking. plain = one of us has no key yet. encrypted = both do. replaced = a
// newer login has my key now.
export type ChatSecurity = "none" | "checking" | "plain" | "encrypted" | "replaced"

export function chatSecurity(chat: ChatSummary): ChatSecurity {
  if (chat.kind !== "direct" || !chat.other_user_id || state === "off") return "none"
  if (state === "replaced") return "replaced"
  if (state === "starting" || !current.has(chat.other_user_id)) return "checking"
  return current.get(chat.other_user_id) ? "encrypted" : "plain"
}

export function noticesFor(chatId: string) {
  return notices.filter((notice) => notice.chatId === chatId)
}

// 30 digits from one person's id and public key: the first 30 bytes of a
// SHA-256 hash, 5 bytes at a time, each turned into 5 digits
async function half(owner: string, publicRaw: Uint8Array) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array([...encoder.encode(owner), ...publicRaw])))
  let digits = ""
  for (let i = 0; i < 30; i += 5) {
    const chunk = hash.slice(i, i + 5).reduce((number, byte) => number * 256 + byte, 0)
    digits += String(chunk % 100_000).padStart(5, "0")
  }
  return digits
}

// The safety number (D43): 60 digits from both public keys. The two halves go in
// sorted order, so it's the same on both screens. If they match when compared
// in person or on a call, nobody swapped the keys in between.
export async function safetyNumber(partnerId: string): Promise<string | null> {
  const theirs = current.get(partnerId)
  if (!mine || !userId || !theirs || state !== "ready") return null
  const halves = await Promise.all([half(userId, mine.publicRaw), half(partnerId, fromBase64(theirs.public_key))])
  return halves.sort().join("")
}
