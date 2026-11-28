import { useEffect, useEffectEvent, useRef, useState } from "react"
import { api } from "@/lib/api"
import { sendCallEvent, useLiveEvents } from "@/lib/live"
import type { CallEnd, CallSignal, ChatSummary } from "@/features/chat/types"

// 1:1 voice and video calls (D42). The sound and the picture go straight
// between the two browsers (WebRTC), or through the relay when they can't.
// The server only rings, passes the browsers' signals along, and writes the
// call's note at the end. One call at a time per tab.

// A random id in the server's shape. crypto.randomUUID needs https (or
// localhost); getRandomValues works everywhere, for testing over the Wi-Fi IP.
function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

// This tab's own name, so the server can tell everyone which tab answered
const TAB_ID = newId()

// Each side says "still here" this often, so the server keeps the call (it
// ends one after 90 s of quiet). It also tells a tab whose line was down that
// the call ended meanwhile.
const ALIVE_EVERY_MS = 20_000
// The server ends a call nobody answers after 30 s. If its "missed" never
// arrives (the line is down), this tab gives up a little later by itself.
const RING_BACKUP_MS = 40_000
// A connection that drops for this long gets a fresh start (an ICE restart).
const RECOVER_AFTER_MS = 4_000
// How long "No answer", "Call ended"... stays on screen
const NOTE_MS = 2_500

// calling = my call is ringing at the other end. ringing = someone is calling me.
// connecting = answered, the browsers are finding each other. active = talking.
export type CallPhase = "calling" | "ringing" | "connecting" | "active" | "ended"

export type Call = {
  id: string
  chatId: string
  peerName: string
  video: boolean
  mine: boolean // I started it
  phase: CallPhase
  connectedAt: number | null // when the two first connected, for the timer
  note: string | null // ended: what happened, in words
}

type TurnLogin = { enabled: boolean; username: string; credential: string; port: number }

// What a blocked or missing mic or camera means, in words
function mediaProblem(error: unknown, video: boolean) {
  const name = error instanceof DOMException ? error.name : ""
  const what = video ? "camera and microphone" : "microphone"
  if (name === "NotAllowedError" || name === "SecurityError") {
    return `Parley can't use your ${what}. Allow it in your browser's site settings, then try again.`
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") return `No ${what} found.`
  if (name === "NotReadableError") return `Your ${what} is in use by another app.`
  return `Couldn't start your ${what}.`
}

async function getMedia(video: boolean): Promise<MediaStream | string> {
  // Only on a secure page (https, or localhost)
  if (!navigator.mediaDevices?.getUserMedia) return "Calls need a secure (https) connection."
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: video ? { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } } : false,
    })
  } catch (error) {
    return mediaProblem(error, video)
  }
}

// The relay, with a short-lived login (about 1 hour). It's on the same host as
// the site. None on the laptop: calls there connect directly (D42).
async function iceServers(): Promise<RTCIceServer[]> {
  try {
    const login = await api<TurnLogin>("/calls/turn")
    if (!login.enabled) return []
    const host = location.hostname
    return [
      { urls: `stun:${host}:${login.port}` },
      {
        urls: [`turn:${host}:${login.port}?transport=udp`, `turn:${host}:${login.port}?transport=tcp`],
        username: login.username,
        credential: login.credential,
      },
    ]
  } catch {
    return [] // still try: two browsers on one network can connect directly
  }
}

// What the end of a call means for this side, or null to just close
function endNote(outcome: CallEnd, call: Call): string | null {
  switch (outcome) {
    case "busy":
      return `${call.peerName} is on another call`
    case "not_allowed":
      return "You can't call this person"
    case "limit":
      return "Too many calls. Try again in a minute."
    case "unavailable":
      return "Calls aren't available right now. Try again soon."
    case "missed":
      return call.mine ? "No answer" : null
    case "declined":
      return call.mine ? `${call.peerName} declined` : null
    case "gone":
      return call.phase === "ringing" ? null : "Call ended"
    case "answered":
      return "Call ended"
  }
}

// A soft two-tone ring, made in the browser, so there's no sound file. Browsers
// may keep it silent until the page has been clicked once; the screen still shows the call.
function startRingtone() {
  let context: AudioContext
  try {
    context = new AudioContext()
  } catch {
    return () => {}
  }
  const ring = () => {
    for (const start of [0, 0.5]) {
      const tone = context.createOscillator()
      const volume = context.createGain()
      tone.frequency.value = 440
      volume.gain.setValueAtTime(0.0001, context.currentTime + start)
      volume.gain.exponentialRampToValueAtTime(0.15, context.currentTime + start + 0.05)
      volume.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + start + 0.4)
      tone.connect(volume).connect(context.destination)
      tone.start(context.currentTime + start)
      tone.stop(context.currentTime + start + 0.45)
    }
  }
  context.resume().catch(() => {})
  ring()
  const timer = window.setInterval(ring, 3000)
  return () => {
    clearInterval(timer)
    context.close().catch(() => {})
  }
}

export function useCalls() {
  const [call, setCall] = useState<Call | null>(null)
  const [localStream, setLocalStream] = useState<MediaStream | null>(null)
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null)
  const [muted, setMuted] = useState(false)
  const [cameraOff, setCameraOff] = useState(false)
  const [peerCameraOff, setPeerCameraOff] = useState(false)

  // The same things for the event handlers, which must see them at once
  const callRef = useRef<Call | null>(null)
  const pcRef = useRef<RTCPeerConnection | null>(null)
  const localRef = useRef<MediaStream | null>(null)
  const serversRef = useRef<RTCIceServer[]>([])
  // This tab is in the call: it started it, or the server said it answered first
  const ownRef = useRef(false)
  // Addresses that came before the offer or answer they belong to
  const pendingIce = useRef<RTCIceCandidateInit[]>([])
  // Signals are handled one after another, in the order they came
  const queue = useRef<Promise<void>>(Promise.resolve())
  const timers = useRef<{ ring?: number; alive?: number; recover?: number; note?: number }>({})
  const stopRing = useRef<() => void>(() => {})

  // The call right now (a function, so TypeScript doesn't assume it never changes across an await)
  function currentId() {
    return callRef.current?.id
  }

  function show(next: Call | null) {
    callRef.current = next
    setCall(next)
  }

  function signal(data: CallSignal) {
    const current = callRef.current
    if (current) sendCallEvent("call.signal", { call_id: current.id, signal: data })
  }

  // Everything this call used is let go: mic, camera, connection, timers, ring
  function release() {
    stopRing.current()
    stopRing.current = () => {}
    const t = timers.current
    clearTimeout(t.ring)
    clearInterval(t.alive)
    clearTimeout(t.recover)
    timers.current = { note: t.note }
    pcRef.current?.close()
    pcRef.current = null
    for (const track of localRef.current?.getTracks() ?? []) track.stop()
    localRef.current = null
    ownRef.current = false
    pendingIce.current = []
    setLocalStream(null)
    setRemoteStream(null)
    setMuted(false)
    setCameraOff(false)
    setPeerCameraOff(false)
  }

  // The call is over for this tab: show why for a moment, or just close
  function finish(note: string | null) {
    const current = callRef.current
    release()
    clearTimeout(timers.current.note)
    if (current && note) {
      show({ ...current, phase: "ended", note })
      timers.current.note = window.setTimeout(() => show(null), NOTE_MS)
    } else {
      show(null)
    }
  }

  function holdMedia(stream: MediaStream) {
    localRef.current = stream
    setLocalStream(stream)
  }

  // "Still here", every 20 s, while this tab is in the call
  function keepAlive(callId: string) {
    clearInterval(timers.current.alive)
    timers.current.alive = window.setInterval(() => sendCallEvent("call.alive", { call_id: callId }), ALIVE_EVERY_MS)
  }

  function connection() {
    if (pcRef.current) return pcRef.current
    const pc = new RTCPeerConnection({ iceServers: serversRef.current })
    const local = localRef.current
    for (const track of local?.getTracks() ?? []) pc.addTrack(track, local!)
    pc.onicecandidate = (event) => {
      if (event.candidate) signal({ kind: "ice", candidate: event.candidate.toJSON() })
    }
    pc.ontrack = (event) => setRemoteStream(event.streams[0] ?? new MediaStream([event.track]))
    pc.onconnectionstatechange = () => connectionChanged(pc)
    pcRef.current = pc
    return pc
  }

  function connectionChanged(pc: RTCPeerConnection) {
    if (pc !== pcRef.current) return
    const current = callRef.current
    if (!current) return
    if (pc.connectionState === "connected") {
      clearTimeout(timers.current.recover)
      // The timer keeps counting through a reconnect
      if (current.phase !== "active")
        show({ ...current, phase: "active", connectedAt: current.connectedAt ?? Date.now() })
    } else if (pc.connectionState === "failed") {
      recover()
    } else if (pc.connectionState === "disconnected") {
      clearTimeout(timers.current.recover)
      timers.current.recover = window.setTimeout(recover, RECOVER_AFTER_MS)
    }
  }

  // The network changed or dropped: find a new path (an ICE restart). The
  // caller makes the new offer; the callee asks the caller to.
  function recover() {
    const current = callRef.current
    if (!current || !ownRef.current || !pcRef.current) return
    if (current.mine) makeOffer(true)
    else signal({ kind: "restart" })
  }

  function makeOffer(restart: boolean) {
    queue.current = queue.current
      .then(async () => {
        const pc = connection()
        const offer = await pc.createOffer({ iceRestart: restart })
        await pc.setLocalDescription(offer)
        signal({ kind: "offer", sdp: offer.sdp ?? "" })
      })
      .catch(() => {})
  }

  async function addPendingIce(pc: RTCPeerConnection) {
    for (const candidate of pendingIce.current.splice(0)) await pc.addIceCandidate(candidate).catch(() => {})
  }

  async function handleSignal(data: CallSignal) {
    const current = callRef.current
    if (!current || !ownRef.current) return
    if (data.kind === "offer") {
      const pc = connection()
      await pc.setRemoteDescription({ type: "offer", sdp: data.sdp })
      await addPendingIce(pc)
      const answer = await pc.createAnswer()
      await pc.setLocalDescription(answer)
      signal({ kind: "answer", sdp: answer.sdp ?? "" })
    } else if (data.kind === "answer") {
      const pc = pcRef.current
      if (!pc || pc.signalingState !== "have-local-offer") return
      await pc.setRemoteDescription({ type: "answer", sdp: data.sdp })
      await addPendingIce(pc)
    } else if (data.kind === "ice") {
      const pc = pcRef.current
      if (pc?.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {})
      else pendingIce.current.push(data.candidate)
    } else if (data.kind === "camera") {
      setPeerCameraOff(!data.on)
    } else if (data.kind === "restart" && current.mine) {
      makeOffer(true)
    }
  }

  // I call someone in a direct chat
  async function start(chat: ChatSummary, video: boolean) {
    if (callRef.current || chat.kind !== "direct") return
    const id = newId()
    show({
      id,
      chatId: chat.id,
      peerName: chat.name,
      video,
      mine: true,
      phase: "calling",
      connectedAt: null,
      note: null,
    })
    const media = await getMedia(video)
    if (currentId() !== id) {
      // Hung up while the browser asked for the mic
      if (typeof media !== "string") for (const track of media.getTracks()) track.stop()
      return
    }
    if (typeof media === "string") return finish(media)
    holdMedia(media)
    serversRef.current = await iceServers()
    if (currentId() !== id) return
    ownRef.current = true
    if (!sendCallEvent("call.start", { call_id: id, chat_id: chat.id, video })) {
      return finish("You're offline. Try again when Parley reconnects.")
    }
    timers.current.ring = window.setTimeout(() => {
      if (callRef.current?.id === id && callRef.current.phase === "calling") finish("No answer")
    }, RING_BACKUP_MS)
  }

  async function accept() {
    const current = callRef.current
    if (!current || current.phase !== "ringing") return
    stopRing.current()
    clearTimeout(timers.current.ring)
    show({ ...current, phase: "connecting" })
    const media = await getMedia(current.video)
    if (currentId() !== current.id) {
      if (typeof media !== "string") for (const track of media.getTracks()) track.stop()
      return
    }
    if (typeof media === "string") {
      sendCallEvent("call.decline", { call_id: current.id })
      return finish(media)
    }
    holdMedia(media)
    serversRef.current = await iceServers()
    if (currentId() !== current.id) return
    // Ready for the offer before saying yes: it comes right after
    connection()
    if (!sendCallEvent("call.accept", { call_id: current.id, tab_id: TAB_ID })) {
      finish("You're offline, so the call couldn't connect.")
    }
  }

  function decline() {
    const current = callRef.current
    if (current) sendCallEvent("call.decline", { call_id: current.id })
    finish(null)
  }

  function hangUp() {
    const current = callRef.current
    if (!current) return
    if (current.phase === "ended") return show(null)
    if (current.phase === "ringing") return decline()
    sendCallEvent("call.end", { call_id: current.id })
    finish(null)
  }

  function toggleMute() {
    const next = !muted
    for (const track of localRef.current?.getAudioTracks() ?? []) track.enabled = !next
    setMuted(next)
  }

  function toggleCamera() {
    const next = !cameraOff
    for (const track of localRef.current?.getVideoTracks() ?? []) track.enabled = !next
    setCameraOff(next)
    // The other side shows my name instead of a black picture
    signal({ kind: "camera", on: !next })
  }

  useLiveEvents((event) => {
    const current = callRef.current
    if (event.type === "hello") {
      // Back on the line mid-call: check the call is still on (D42)
      if (current && ownRef.current) sendCallEvent("call.alive", { call_id: current.id })
      return
    }
    if (event.type === "call.ring") {
      // This tab is already in a call (the server says "busy" to everyone else)
      if (current && current.phase !== "ended") return
      clearTimeout(timers.current.note)
      const ring = event.data
      show({
        id: ring.call_id,
        chatId: ring.chat_id,
        peerName: ring.caller_name,
        video: ring.video,
        mine: false,
        phase: "ringing",
        connectedAt: null,
        note: null,
      })
      stopRing.current = startRingtone()
      timers.current.ring = window.setTimeout(() => {
        if (callRef.current?.id === ring.call_id && callRef.current.phase === "ringing") finish(null)
      }, RING_BACKUP_MS)
      return
    }
    if (!current || !("call_id" in event.data) || event.data.call_id !== current.id) return

    if (event.type === "call.accepted") {
      if (current.mine) {
        if (!ownRef.current) return
        clearTimeout(timers.current.ring)
        show({ ...current, phase: "connecting" })
        keepAlive(current.id)
        makeOffer(false)
      } else if (event.data.tab_id === TAB_ID) {
        ownRef.current = true
        keepAlive(current.id)
      } else {
        // Answered in another tab: this one stops ringing
        finish(null)
      }
    } else if (event.type === "call.signal") {
      const data = event.data.signal
      queue.current = queue.current.then(() => handleSignal(data)).catch(() => {})
    } else if (event.type === "call.ended") {
      finish(endNote(event.data.outcome, current))
    }
  })

  // The network came back, maybe a different one: find a new path at once
  const onOnline = useEffectEvent(() => recover())
  // Closing the tab mid-call hangs up, so the other side isn't left waiting
  const onLeave = useEffectEvent(() => {
    const current = callRef.current
    if (!current || current.phase === "ended") return
    if (current.phase === "ringing") sendCallEvent("call.decline", { call_id: current.id })
    else if (ownRef.current) sendCallEvent("call.end", { call_id: current.id })
  })
  const onUnmount = useEffectEvent(() => {
    onLeave()
    release()
    clearTimeout(timers.current.note)
  })
  useEffect(() => {
    const online = () => onOnline()
    const leave = () => onLeave()
    window.addEventListener("online", online)
    window.addEventListener("pagehide", leave)
    return () => {
      window.removeEventListener("online", online)
      window.removeEventListener("pagehide", leave)
      // Log-out
      onUnmount()
    }
  }, [])

  return {
    call,
    localStream,
    remoteStream,
    muted,
    cameraOff,
    peerCameraOff,
    start,
    accept,
    decline,
    hangUp,
    toggleMute,
    toggleCamera,
  }
}

export type Calls = ReturnType<typeof useCalls>
