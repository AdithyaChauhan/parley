import { useEffect, useState } from "react"
import { ArrowLeft, ChevronLeft, ChevronRight, Lock } from "lucide-react"
import { Avatar } from "@/components/Avatar"
import { safetyNumber } from "@/lib/e2ee"
import { cn } from "@/lib/utils"
import { GroupMembers, GroupName } from "./GroupPanel"
import { SharedFiles } from "./SharedFiles"
import { lastSeenText } from "./time"
import { tintFor, type ChatSummary, type GroupMember } from "./types"
import { useEncryption } from "./useEncryption"

// A direct chat's encryption (D43): the 60-digit safety number, in 12 groups of
// 5, to compare with the other person's screen. Or why there isn't one yet.
function Encryption({ chat }: { chat: ChatSummary }) {
  const { security, version } = useEncryption(chat)
  const [number, setNumber] = useState<string | null>(null)
  const partnerId = chat.other_user_id

  // Worked out again whenever a key changes (version), even if the chat stays encrypted
  useEffect(() => {
    let ignore = false
    if (security === "encrypted" && partnerId) safetyNumber(partnerId).then((value) => !ignore && setNumber(value))
    return () => {
      ignore = true
    }
  }, [security, partnerId, version])

  if (security === "none" || security === "checking") return null
  return (
    <section className="pb-5">
      <h3 className="mb-2 flex items-center gap-1.5 text-label">
        <Lock className="size-3.5" />
        Encryption
      </h3>
      {security === "encrypted" && number && (
        <>
          <p className="grid max-w-80 grid-cols-4 gap-x-3 gap-y-1 rounded-lg bg-row-selected p-3 text-sm tracking-wider tabular-nums">
            {number.match(/\d{5}/g)?.map((group, i) => <span key={i}>{group}</span>)}
          </p>
          <p className="mt-2 text-sm text-muted-foreground">
            Your safety number with {chat.name}. Compare it with their screen, in person or on a call. If it matches,
            nobody can read your messages in between.
          </p>
        </>
      )}
      {security === "plain" && (
        <p className="text-sm text-muted-foreground">
          Not encrypted yet: {chat.name} hasn't logged in since end-to-end encryption arrived.
        </p>
      )}
      {security === "replaced" && (
        <p className="text-sm text-muted-foreground">
          You logged in on another browser, so this one no longer holds your key.
        </p>
      )}
    </section>
  )
}

type SidePanelProps = {
  chat: ChatSummary
  open: boolean // 1280px and up: open, or folded to the strip
  onToggle: () => void
  onBack: () => void
  narrowVisible: boolean // below 1280px: it's the panel's turn instead of the conversation's
  // Groups (D37): who's in it, and what changed
  chats: ChatSummary[]
  myId: string
  members: GroupMember[] | null
  onMembersChanged: (members: GroupMember[]) => void
  onChatChanged: (chat: ChatSummary) => void
}

// The right panel: the open chat's name, a group's members (D37), and its shared files.
// 1280px and up: a column of its own, which folds to a thin strip (reference-3).
// Below 1280px there's no room for it, so it takes the conversation's place when you
// tap the chat's name, with a back arrow to return (D8). On a phone that's a full screen.
export function SidePanel({
  chat,
  open,
  onToggle,
  onBack,
  narrowVisible,
  chats,
  myId,
  members,
  onMembersChanged,
  onChatChanged,
}: SidePanelProps) {
  const tint = tintFor(chat.id)
  const group = chat.kind === "group"

  return (
    <>
      <aside
        className={cn(
          "min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-4 scrollbar-thin xl:w-85 xl:flex-none",
          narrowVisible ? "flex" : "hidden",
          open ? "xl:flex" : "xl:hidden",
        )}
      >
        <div className="relative flex flex-col items-center pt-6 pb-5">
          {/* Below 1280px: a back arrow to the conversation in the top-left corner, no header or title (D8) */}
          <button
            type="button"
            onClick={onBack}
            aria-label="Back to the conversation"
            className="absolute top-4 left-0 flex size-10 items-center justify-center rounded-lg bg-row-selected text-muted-foreground xl:hidden"
          >
            <ArrowLeft className="size-4" />
          </button>
          <button
            type="button"
            onClick={onToggle}
            aria-label="Fold the panel"
            className="absolute top-5 right-0 hidden size-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-row-selected xl:flex"
          >
            <ChevronRight className="size-5" />
          </button>
          <Avatar name={chat.name} tint={tint} size="lg" />
          {group ? (
            <GroupName key={chat.name} chat={chat} onChatChanged={onChatChanged} />
          ) : (
            <p className="mt-2 max-w-full truncate px-10 text-name">{chat.name}</p>
          )}
          {/* A 1:1 chat: online or last seen, like the conversation header (D8). A group: how many are in it (D37). */}
          <p className="text-sm text-muted-foreground">
            {group
              ? chat.left
                ? "You're no longer a member"
                : members
                  ? `Group · ${members.length} members`
                  : "Group"
              : chat.online
                ? "online"
                : lastSeenText(chat.last_seen)}
          </p>
        </div>

        {group && (
          <GroupMembers
            chat={chat}
            chats={chats}
            myId={myId}
            members={members}
            onMembersChanged={onMembersChanged}
            onChatChanged={onChatChanged}
          />
        )}

        {/* A direct chat: its safety number (D43) */}
        {/* Its own key: SharedFiles below uses the chat id, and two siblings can't share one */}
        {!group && <Encryption key={`encryption-${chat.id}`} chat={chat} />}

        {/* Everything shared in this chat (D38) */}
        <SharedFiles key={chat.id} chatId={chat.id} />
      </aside>

      {/* Folded, 1280px and up: just the open button and the avatar (D8) */}
      <aside className={cn("w-18 shrink-0 flex-col items-center", open ? "hidden" : "hidden xl:flex")}>
        <div className="flex w-full shrink-0 justify-center pt-5">
          <button
            type="button"
            onClick={onToggle}
            aria-label="Open the panel"
            className="flex size-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-row-selected"
          >
            <ChevronLeft className="size-5" />
          </button>
        </div>
        <div className="mt-4">
          <Avatar name={chat.name} tint={tint} />
        </div>
      </aside>
    </>
  )
}
