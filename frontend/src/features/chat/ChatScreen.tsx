import { useEffect, useEffectEvent, useState } from "react"
import { Eye } from "lucide-react"
import { useAuth, type User } from "@/features/auth/useAuth"
import { api } from "@/lib/api"
import { keyPublished, openChats, recheckKeys, rememberChats } from "@/lib/e2ee"
import { prepareFile } from "@/lib/files"
import { keep, openCopy, syncCopy, type Kept } from "@/lib/localCopy"
import { reportDelivered, shownUpTo, useLiveConnection, useLiveEvents } from "@/lib/live"
import { ChatColumn } from "./ChatColumn"
import { Conversation } from "./Conversation"
import { IconRail } from "./IconRail"
import { SidePanel } from "./SidePanel"
import { isEvent, type CallData, type ChatSummary, type NarrowView, type ServerMessage } from "./types"
import { useGroupMembers } from "./useGroupMembers"
import { useOutbox } from "./useOutbox"
import { useHistoryLoad } from "./useSearch"
import { useTyping } from "./useTyping"
import { useVisibleArea } from "./useVisibleArea"
import { CallScreen } from "@/features/calls/CallScreen"
import { useCalls } from "@/features/calls/useCalls"
import type { Section } from "@/features/status/SectionTabs"
import { StatusColumn } from "@/features/status/StatusColumn"
import { StatusComposer, type Draft } from "@/features/status/StatusComposer"
import { StatusViewer } from "@/features/status/StatusViewer"
import type { PersonStatuses, StatusItem } from "@/features/status/types"
import { useStatuses } from "@/features/status/useStatuses"

type LastMessage = NonNullable<ChatSummary["last_message"]>

// The chat list shows each chat's newest message, so it's on this device now (D20)
function reportListDelivered(list: ChatSummary[]) {
  for (const chat of list) {
    if (chat.last_message) reportDelivered(chat.id, chat.last_message.seq)
  }
}

// The server's unread counts, but never more than this tab knows is unread:
// newest − the higher of (the server's read bookmark, what this tab has shown).
// So a badge never comes back while my "read" is still on its way (D20).
function withMyReads(list: ChatSummary[]) {
  return list.map((chat) => {
    const newest = chat.last_message?.seq ?? 0
    const unread = Math.max(0, Math.min(chat.unread, newest - shownUpTo(chat.id)))
    return unread === chat.unread ? chat : { ...chat, unread }
  })
}

// The whole main screen. It holds the chat list and which chat is open;
// the open chat's messages live in Conversation (useMessages).
export function ChatScreen({ user }: { user: User }) {
  const { logout } = useAuth()
  const [chats, setChats] = useState<ChatSummary[] | null>(null) // null = still loading
  const [loadFailed, setLoadFailed] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  // 1280px and up: the side panel's column is open, or folded to a strip
  const [panelOpen, setPanelOpen] = useState(true)
  // Below 1280px: which part takes the shared spot (see NarrowView)
  const [narrowView, setNarrowView] = useState<NarrowView>("list")
  // Goes up by one each time the chat list is re-checked, so the open chat can re-check with it (D21, D24)
  const [listChecks, setListChecks] = useState(0)
  // A search result was tapped: the chat opens at that message (D40)
  const [jump, setJump] = useState<{ chatId: string; seq: number } | null>(null)
  // My unsaved messages per chat, sent one at a time, in order (D21)
  const outbox = useOutbox(user.id)
  // This screen only shows while logged in, so the line opens on log-in and closes on log-out.
  const live = useLiveConnection()
  // Who is typing in which chat, for the chat list and the open conversation
  const typing = useTyping()
  // The screen's size follows the visible part of the page (the keyboard, on a phone)
  useVisibleArea()
  // "Load all my history", shared by both search boxes
  const history = useHistoryLoad(chats)
  // Chats or Status (D41): the rail switches from 768px, the tabs on a phone
  const [section, setSection] = useState<Section>("chats")
  const statuses = useStatuses()
  // Statuses being watched, full screen, and a new one being written
  const [watching, setWatching] = useState<{ people: PersonStatuses[]; start: number } | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [statusProblem, setStatusProblem] = useState<string | null>(null)
  const statusUnseen = statuses.feed?.people.some((person) => !person.all_viewed) ?? false
  // Voice and video calls (D42): one at a time, shown over everything
  const calls = useCalls()

  // This device's copy of my messages, for search (D40). First, so it's open
  // for everything below.
  useEffect(() => {
    openCopy(user.id)
  }, [user.id])

  // My real chats, newest activity first. The first one opens on its own.
  useEffect(() => {
    let ignore = false
    // Encrypted previews are opened first (D43)
    api<ChatSummary[]>("/chats")
      .then(openChats)
      .then((list) => {
        if (ignore) return
        setChats(withMyReads(list))
        setOpenId((current) => current ?? list[0]?.id ?? null)
        reportListDelivered(list)
        syncCopy(list)
      })
      .catch(() => !ignore && setLoadFailed(true))
    return () => {
      ignore = true
    }
  }, [])

  // The chat list again, quietly (a failure leaves the old list up): a chat I
  // don't have yet, or back on the line, when previews, unread counts and even
  // whole chats may have changed while it was down (D21)
  function reloadChats() {
    api<ChatSummary[]>("/chats")
      .then(openChats)
      .then((list) => {
        setChats(withMyReads(list))
        setLoadFailed(false)
        setOpenId((current) => current ?? list[0]?.id ?? null)
        reportListDelivered(list)
        syncCopy(list)
        setListChecks((n) => n + 1)
      })
      .catch(() => {})
  }

  const openChat = chats?.find((chat) => chat.id === openId) ?? null
  // The open group's members, for its header and side panel (D37)
  const group = useGroupMembers(openChat)

  // My row changed after a group action (renamed, or I left): swap it in place
  function chatChanged(changed: ChatSummary) {
    setChats((all) => all && all.map((chat) => (chat.id === changed.id ? changed : chat)))
  }

  // Opening a chat doesn't clear its unread count by itself: the Conversation
  // does that (markRead) once the messages are really on screen (D20).
  function selectChat(id: string) {
    setOpenId(id)
    setNarrowView("chat")
  }

  function openHit(hit: Kept) {
    selectChat(hit.chatId)
    setJump({ chatId: hit.chatId, seq: hit.seq })
  }

  // Watch someone's statuses, then everyone after them in the column's order:
  // new ones first, then the ones I've seen. My own id: just mine.
  function openStatuses(userId: string) {
    const feed = statuses.feed
    if (!feed) return
    if (userId === user.id) {
      setWatching({ people: [{ user_id: user.id, name: user.name, statuses: feed.mine, all_viewed: true }], start: 0 })
      return
    }
    const ordered = [...feed.people.filter((p) => !p.all_viewed), ...feed.people.filter((p) => p.all_viewed)]
    setWatching({ people: ordered, start: Math.max(0, ordered.findIndex((p) => p.user_id === userId)) })
  }

  async function pickStatusPhoto(file: File) {
    setStatusProblem(null)
    const prepared = await prepareFile(file)
    if (typeof prepared === "string") setStatusProblem(prepared)
    else if (prepared.category !== "image") setStatusProblem("A status can be a photo or text")
    else setDraft({ kind: "photo", file: prepared, localUrl: URL.createObjectURL(prepared.blob) })
  }

  function closeDraft() {
    if (draft?.kind === "photo") URL.revokeObjectURL(draft.localUrl)
    setDraft(null)
  }

  // A reply goes into our direct chat, through the outbox like any message,
  // with a small copy of the status (D41)
  function replyToStatus(person: PersonStatuses, status: StatusItem, text: string) {
    const chat = chats?.find((c) => c.kind === "direct" && c.other_user_id === person.user_id)
    if (!chat) return
    outbox.send(chat.id, text, {
      id: status.id,
      kind: status.kind,
      body: status.body.slice(0, 100),
      color: status.color,
      preview: status.preview,
    })
  }

  // The open chat sent "read": nothing in it is unread any more
  function markRead(chatId: string) {
    setChats((all) => {
      if (!all?.some((chat) => chat.id === chatId && chat.unread > 0)) return all // already 0
      return all.map((chat) => (chat.id === chatId ? { ...chat, unread: 0 } : chat))
    })
  }

  // My read bookmark moved, maybe in another tab (D20). Unread is at most the
  // newest number minus it. Changes and group notes have numbers but don't
  // count (D39), so this can leave the badge a little high until the next re-check.
  // A "delivered" or late receipt never raises it.
  function myReadMoved(chatId: string, readUpTo: number) {
    setChats(
      (all) =>
        all &&
        all.map((chat) => {
          if (chat.id !== chatId) return chat
          const unread = Math.max(0, (chat.last_message?.seq ?? 0) - readUpTo)
          return unread < chat.unread ? { ...chat, unread } : chat
        }),
    )
  }

  // Someone I share a chat with came online or went offline (D22)
  function presenceChanged(userId: string, online: boolean, lastSeen: string | null) {
    setChats(
      (all) =>
        all && all.map((chat) => (chat.other_user_id === userId ? { ...chat, online, last_seen: lastSeen } : chat)),
    )
  }

  // While a chat is open, check everyone's online status again every 60 s.
  // A crashed tab never says goodbye, so no "offline" news ever comes for it:
  // only its time running out on the server tells (D22).
  const recheckPresence = useEffectEvent(() => reloadChats())
  useEffect(() => {
    if (!openId) return
    const timer = window.setInterval(recheckPresence, 60_000)
    return () => clearInterval(timer)
  }, [openId])

  // From the "+" box. If we already had this chat, just open it.
  function chatStarted(chat: ChatSummary) {
    rememberChats([chat]) // so its first message can be encrypted (D43)
    setChats((all) => {
      const list = all ?? []
      return list.some((c) => c.id === chat.id) ? list : [chat, ...list]
    })
    selectChat(chat.id)
  }

  // A saved message reached this tab: my send's reply, or one pushed live.
  // Its chat moves to the top. My own message arrives twice (the reply and the
  // push), so only a newer number changes the preview.
  function messageArrived(message: ServerMessage) {
    setChats((all) => {
      const chat = all?.find((c) => c.id === message.chat_id)
      if (!all || !chat) return all
      const isNew = message.seq > (chat.last_message?.seq ?? 0)
      const lastMessage = isNew
        ? {
            seq: message.seq,
            preview: message.body, // already opened, if it was encrypted (D43)
            enc: message.enc,
            client_msg_id: message.client_msg_id,
            unreadable: message.unreadable,
            created_at: message.created_at,
            kind: message.kind as LastMessage["kind"], // events never come here
            sender_id: message.sender_id,
            sender_name: message.sender_name,
            data: message.data as LastMessage["data"],
            deleted: message.deleted,
          }
        : chat.last_message
      // Sending counts as reading everything above it (T14), like on the server.
      // Their new message adds 1, but a group note doesn't (D39), and of the call
      // notes only a missed call does (D42). If the chat is open and you're
      // looking, the Conversation sends "read" and sets it back to 0 before the screen is drawn.
      const counts =
        message.kind === "call"
          ? (message.data as CallData | null)?.outcome === "missed"
          : message.kind !== "system"
      let unread = chat.unread
      if (message.sender_id === user.id) unread = 0
      else if (isNew && counts) unread += 1
      return [{ ...chat, last_message: lastMessage, unread }, ...all.filter((c) => c.id !== chat.id)]
    })
  }

  // A reaction, edit or delete (D39). It doesn't move the chat or add to unread.
  // The preview changes only if it's showing the message that changed.
  function messageChanged(event: ServerMessage) {
    const target = event.target
    if (!target) return
    setChats(
      (all) =>
        all &&
        all.map((chat) => {
          const last = chat.last_message
          if (chat.id !== event.chat_id || last?.seq !== target.seq) return chat
          const changed = {
            ...last,
            preview: target.body,
            enc: target.enc,
            unreadable: target.unreadable,
            data: target.data as LastMessage["data"],
            deleted: target.deleted,
          }
          return { ...chat, last_message: changed }
        }),
    )
  }

  // A new message pushed live (D20). It's on this device now, so tell the server.
  // A chat I don't have yet (someone just started it with me): load the list again.
  // A receipt about me: I read something, here or in another tab.
  // A hello: on the line again, so catch up on the list (D21).
  // Presence: someone's green dot turns on or off.
  useLiveEvents((event) => {
    if (event.type === "hello") {
      reloadChats()
      recheckKeys() // is this browser's key still mine? (D43)
      return
    }
    // Someone published a new key: compare it here, never trusting the server's word (D43)
    if (event.type === "key") {
      keyPublished(event.data.user_id)
      return
    }
    if (event.type === "presence") {
      presenceChanged(event.data.user_id, event.data.online, event.data.last_seen)
      return
    }
    if (event.type === "receipt" && event.data.user_id === user.id) {
      myReadMoved(event.data.chat_id, event.data.read_up_to)
      return
    }
    if (event.type !== "message.new") return
    const message = event.data
    reportDelivered(message.chat_id, message.seq)
    keep([message], true)
    if (!chats) return // the list is still loading, and will include it
    if (isEvent(message)) {
      messageChanged(message)
      return
    }
    if (chats.some((chat) => chat.id === message.chat_id)) {
      messageArrived(message)
      // A group note can change the row itself: its name, my role, or that I'm
      // no longer in it (D37). The list has the truth, so ask it again.
      if (message.kind === "system") reloadChats()
    } else {
      reloadChats()
    }
  })

  return (
    // Fills the part of the window you can see, with no outer frame (D8). Pinned
    // there (fixed), so the page itself never scrolls: on a phone with the
    // keyboard open, only the message list moves.
    <div className="fixed inset-x-0 top-[var(--visible-top,0px)] flex h-[var(--visible-height,100dvh)] flex-col overflow-hidden bg-card md:flex-row">
      <IconRail myName={user.name} section={section} onSection={setSection} statusUnseen={statusUnseen} />
      {section === "status" ? (
        <StatusColumn
          feed={statuses.feed}
          myId={user.id}
          myName={user.name}
          phoneVisible
          onSection={setSection}
          onOpen={openStatuses}
          onWriteText={() => setDraft({ kind: "text" })}
          onPickPhoto={pickStatusPhoto}
          problem={statusProblem}
        />
      ) : (
        <ChatColumn
          chats={chats}
          loadFailed={loadFailed}
          openId={openId}
          onSelect={selectChat}
          onChatStarted={chatStarted}
          typing={typing}
          phoneVisible={narrowView === "list"}
          myId={user.id}
          myName={user.name}
          live={live}
          onLogout={logout}
          history={history}
          onOpenHit={openHit}
          onSection={setSection}
          statusUnseen={statusUnseen}
        />
      )}
      {section === "status" ? (
        <section className="hidden min-w-0 flex-1 flex-col items-center justify-center gap-3 bg-conversation text-muted-foreground md:my-4 md:mr-4 md:flex md:min-w-90 md:rounded-panel">
          <Eye className="size-8" />
          Pick a status to watch it
        </section>
      ) : openChat ? (
        <>
          {/* key: a new chat gets a fresh Conversation, with its own messages */}
          <Conversation
            key={openChat.id}
            chat={openChat}
            myId={user.id}
            unsent={outbox.unsent[openChat.id] ?? []}
            onSend={(body) => outbox.send(openChat.id, body)}
            onRetry={(message) => outbox.retry(openChat.id, message)}
            onSendFile={(file) => outbox.sendFile(openChat.id, file)}
            onCancel={(message) => outbox.cancel(openChat.id, message)}
            typing={typing[openChat.id]}
            members={group.members}
            onRead={() => markRead(openChat.id)}
            onBack={() => setNarrowView("list")}
            onOpenPanel={() => setNarrowView("panel")}
            view={narrowView}
            listChecks={listChecks}
            lineDown={live === "reconnecting"}
            jump={jump?.chatId === openChat.id ? jump.seq : null}
            onJumped={() => setJump(null)}
            history={history}
            onOpenHit={openHit}
            onCall={
              openChat.kind === "direct" && !openChat.left ? (video) => calls.start(openChat, video) : null
            }
          />
          <SidePanel
            chat={openChat}
            open={panelOpen}
            onToggle={() => setPanelOpen((open) => !open)}
            onBack={() => setNarrowView("chat")}
            narrowVisible={narrowView === "panel"}
            chats={chats ?? []}
            myId={user.id}
            members={group.members}
            onMembersChanged={(list) => group.setMembers(openChat.id, list)}
            onChatChanged={chatChanged}
          />
        </>
      ) : (
        <section className="hidden min-w-0 flex-1 items-center justify-center bg-conversation text-muted-foreground md:my-4 md:mr-4 md:flex md:min-w-90 md:rounded-panel">
          {chats ? "Pick a chat, or start one with +" : ""}
        </section>
      )}
      {watching && (
        <StatusViewer
          people={watching.people}
          start={watching.start}
          myId={user.id}
          onClose={() => setWatching(null)}
          onSeen={statuses.seen}
          onReply={replyToStatus}
          onDeleted={statuses.reload}
        />
      )}
      <CallScreen calls={calls} />
      {draft && (
        <StatusComposer
          draft={draft}
          onClose={closeDraft}
          onPosted={() => {
            closeDraft()
            statuses.reload()
          }}
        />
      )}
    </div>
  )
}
