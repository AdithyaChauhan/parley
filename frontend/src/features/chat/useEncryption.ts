import { useEffect, useSyncExternalStore } from "react"
import { chatSecurity, checkPartner, keysVersion, noticesFor, onKeysChanged } from "@/lib/e2ee"
import type { ChatSummary } from "./types"

// Whether this chat is end-to-end encrypted, and its "security code changed"
// notes (D43). Redraws whenever a key is checked, fetched or changes.
export function useEncryption(chat: ChatSummary) {
  // The number only says "something changed": the values are read below
  const version = useSyncExternalStore(onKeysChanged, keysVersion)
  const partnerId = chat.kind === "direct" ? chat.other_user_id : null

  // Opening a chat fetches the partner's key again, so a change since last time
  // shows now, not only after a send is refused
  useEffect(() => {
    if (partnerId) checkPartner(partnerId)
  }, [partnerId])

  return { security: chatSecurity(chat), notices: noticesFor(chat.id), version }
}
