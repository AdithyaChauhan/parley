import { useEffect, useRef, useState } from "react"
import { Mic, MicOff, Phone, PhoneOff, Video, VideoOff } from "lucide-react"
import { Avatar } from "@/components/Avatar"
import { tintFor } from "@/features/chat/types"
import { cn } from "@/lib/utils"
import { callLength } from "./callText"
import type { Call, Calls } from "./useCalls"

// The time since the two connected, ticking every second
function useTimer(since: number | null) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (since === null) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [since])
  return since === null ? null : callLength((now - since) / 1000)
}

// A <video> or <audio> showing a live stream
function Live({
  stream,
  kind,
  muted,
  className,
}: {
  stream: MediaStream | null
  kind: "video" | "audio"
  muted?: boolean
  className?: string
}) {
  const ref = useRef<HTMLVideoElement & HTMLAudioElement>(null)
  useEffect(() => {
    if (ref.current && ref.current.srcObject !== stream) ref.current.srcObject = stream
  }, [stream])
  if (kind === "audio") return <audio ref={ref} autoPlay />
  // playsInline: an iPhone would otherwise open its own full-screen player
  return <video ref={ref} autoPlay playsInline muted={muted} className={className} />
}

function statusLine(call: Call, timer: string | null) {
  switch (call.phase) {
    case "calling":
      return "Calling..."
    case "ringing":
      return call.video ? "Incoming video call" : "Incoming voice call"
    case "connecting":
      return "Connecting..."
    case "active":
      return timer ?? ""
    case "ended":
      return call.note ?? ""
  }
}

function RoundButton({
  label,
  onClick,
  tone = "plain",
  children,
}: {
  label: string
  onClick: () => void
  tone?: "plain" | "off" | "red" | "green"
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className={cn(
        "flex size-14 items-center justify-center rounded-full transition-colors",
        tone === "plain" && "bg-white/15 text-white hover:bg-white/25",
        tone === "off" && "bg-white text-neutral-900 hover:bg-white/85",
        tone === "red" && "bg-red-600 text-white hover:bg-red-500",
        tone === "green" && "bg-emerald-600 text-white hover:bg-emerald-500",
      )}
    >
      {children}
    </button>
  )
}

// Someone is calling me. Every open tab shows this; the first to answer takes
// the call (D42). A card at the top from 768px, the whole screen on a phone.
function Incoming({ call, calls }: { call: Call; calls: Calls }) {
  return (
    <div
      role="dialog"
      aria-label={`${call.video ? "Video" : "Voice"} call from ${call.peerName}`}
      className="fixed inset-x-0 top-[var(--visible-top,0px)] z-50 flex h-[var(--visible-height,100dvh)] flex-col items-center justify-between bg-call px-6 py-16 text-white md:inset-x-auto md:top-6 md:left-1/2 md:h-auto md:w-90 md:-translate-x-1/2 md:gap-6 md:rounded-panel md:py-8 md:shadow-2xl"
    >
      <div className="flex flex-col items-center gap-3 text-center">
        <Avatar name={call.peerName} tint={tintFor(call.chatId)} size="lg" />
        <p className="text-xl font-medium">{call.peerName}</p>
        <p className="text-sm text-white/70">{statusLine(call, null)}</p>
      </div>
      <div className="flex gap-16 md:gap-12">
        <div className="flex flex-col items-center gap-2 text-sm text-white/80">
          <RoundButton label="Decline" tone="red" onClick={calls.decline}>
            <PhoneOff className="size-6" />
          </RoundButton>
          Decline
        </div>
        <div className="flex flex-col items-center gap-2 text-sm text-white/80">
          <RoundButton label="Accept" tone="green" onClick={calls.accept}>
            {call.video ? <Video className="size-6" /> : <Phone className="size-6" />}
          </RoundButton>
          Accept
        </div>
      </div>
    </div>
  )
}

// Calling, connecting, talking, or the moment after it ended. Full screen at every size.
function InCall({ call, calls }: { call: Call; calls: Calls }) {
  const timer = useTimer(call.connectedAt)
  const theirVideo = call.video && !calls.peerCameraOff && call.phase === "active" && calls.remoteStream
  const ended = call.phase === "ended"
  return (
    <div
      role="dialog"
      aria-label={`${call.video ? "Video" : "Voice"} call with ${call.peerName}`}
      className="fixed inset-x-0 top-[var(--visible-top,0px)] z-50 flex h-[var(--visible-height,100dvh)] flex-col bg-call text-white"
    >
      {/* Their picture fills the screen. A voice call plays the sound only. */}
      {call.video ? (
        <Live
          stream={calls.remoteStream}
          kind="video"
          className={cn("absolute inset-0 size-full object-cover", !theirVideo && "invisible")}
        />
      ) : (
        <Live stream={calls.remoteStream} kind="audio" />
      )}

      <div
        className={cn(
          "relative z-10 flex flex-col items-center gap-2 px-6 pt-[max(2.5rem,env(safe-area-inset-top))] text-center",
          theirVideo && "bg-linear-to-b from-black/60 to-transparent pb-8",
        )}
      >
        {!theirVideo && (
          <div className="mt-[12vh] mb-2">
            <Avatar name={call.peerName} tint={tintFor(call.chatId)} size="lg" />
          </div>
        )}
        <p className="text-xl font-medium">{call.peerName}</p>
        <p className={cn("text-sm", ended ? "max-w-sm text-white" : "text-white/75")} aria-live="polite">
          {statusLine(call, timer)}
        </p>
      </div>

      {/* My own picture, small, mirrored like a mirror */}
      {call.video && calls.localStream && !calls.cameraOff && !ended && (
        <Live
          stream={calls.localStream}
          kind="video"
          muted
          className="absolute right-4 bottom-32 z-10 aspect-3/4 w-24 rounded-xl object-cover shadow-lg -scale-x-100 md:aspect-video md:w-56"
        />
      )}

      <div className="relative z-10 mt-auto flex items-center justify-center gap-6 pt-6 pb-[max(2.5rem,env(safe-area-inset-bottom))]">
        {!ended && (
          <>
            <RoundButton
              label={calls.muted ? "Unmute" : "Mute"}
              tone={calls.muted ? "off" : "plain"}
              onClick={calls.toggleMute}
            >
              {calls.muted ? <MicOff className="size-6" /> : <Mic className="size-6" />}
            </RoundButton>
            {call.video && (
              <RoundButton
                label={calls.cameraOff ? "Turn camera on" : "Turn camera off"}
                tone={calls.cameraOff ? "off" : "plain"}
                onClick={calls.toggleCamera}
              >
                {calls.cameraOff ? <VideoOff className="size-6" /> : <Video className="size-6" />}
              </RoundButton>
            )}
          </>
        )}
        <RoundButton label={ended ? "Close" : "Hang up"} tone="red" onClick={calls.hangUp}>
          <PhoneOff className="size-6" />
        </RoundButton>
      </div>
    </div>
  )
}

export function CallScreen({ calls }: { calls: Calls }) {
  const call = calls.call
  if (!call) return null
  return call.phase === "ringing" ? <Incoming call={call} calls={calls} /> : <InCall call={call} calls={calls} />
}
