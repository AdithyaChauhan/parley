import { Phone, PhoneMissed, Video } from "lucide-react"
import { clockTime } from "@/features/chat/time"
import type { CallData, Message } from "@/features/chat/types"
import { cn } from "@/lib/utils"
import { callNoteText } from "./callText"

// One call in the chat, on the caller's side, with a call-back button
export function CallNote({
  message,
  mine,
  onCallBack,
}: {
  message: Message
  mine: boolean
  onCallBack?: (video: boolean) => void
}) {
  const data = message.data as CallData | null
  if (!data) return null
  const missed = data.outcome === "missed" && !mine
  const Icon = missed ? PhoneMissed : data.video ? Video : Phone
  return (
    <div
      className={cn(
        "flex max-w-[85%] items-center gap-3 rounded-panel px-4 py-2.5",
        mine
          ? "self-end rounded-br-none bg-bubble-mine"
          : "self-start rounded-bl-none bg-bubble-theirs shadow-sm shadow-foreground/5",
      )}
    >
      <span
        className={cn(
          "flex size-9 shrink-0 items-center justify-center rounded-full bg-card",
          missed ? "text-destructive" : "text-primary",
        )}
      >
        <Icon className="size-4" />
      </span>
      <span className="min-w-0">
        <span className="block text-sm">{callNoteText(data, mine)}</span>
        <span className="block text-label text-muted-foreground">{clockTime(message.createdAt)}</span>
      </span>
      {onCallBack && (
        <button
          type="button"
          onClick={() => onCallBack(data.video)}
          className="ml-2 shrink-0 rounded-lg px-2 py-1 text-sm font-medium text-primary hover:bg-card"
        >
          Call back
        </button>
      )}
    </div>
  )
}
