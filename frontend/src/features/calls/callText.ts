import type { CallData } from "@/features/chat/types"

// "4:12", or "1:02:03" past an hour
export function callLength(seconds: number) {
  const s = Math.max(0, Math.round(seconds))
  const hours = Math.floor(s / 3600)
  const minutes = Math.floor((s % 3600) / 60)
  const rest = String(s % 60).padStart(2, "0")
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`
}

// A call's note in words (D42). mine = I made the call.
// "Video call, 4:12", "Missed voice call", "Voice call, no answer"...
export function callNoteText(data: CallData, mine: boolean) {
  const kind = data.video ? "video" : "voice"
  const Kind = data.video ? "Video" : "Voice"
  switch (data.outcome) {
    case "answered":
      return `${Kind} call, ${callLength(data.duration)}`
    case "missed":
      return mine ? `${Kind} call, no answer` : `Missed ${kind} call`
    case "declined":
      return mine ? `${Kind} call, declined` : `Declined ${kind} call`
  }
}
