import uuid
from datetime import datetime

from pydantic import BaseModel, Field

from app.auth.schemas import Email
from app.messages.schemas import Encrypted


# --- What comes in ---


class StartDirectChatRequest(BaseModel):
    # Trimmed and lowercased, the same as at sign-up, so it matches the saved email.
    email: Email


class BookmarkIn(BaseModel):
    """"delivered": the app has every message in this chat up to seq.
    "read": it has shown them on screen, in an open chat, in front (D20).
    The body of the HTTP door; the live line adds the chat id to it."""

    seq: int = Field(ge=1)


# --- What goes out ---


class BookmarksOut(BaseModel):
    """My two bookmarks in a chat, after a "delivered" or "read" (D9)."""

    delivered_up_to: int
    read_up_to: int


class LastMessageOut(BaseModel):
    seq: int
    # Only the start of the text: the grey line under the chat's name.
    # Empty for an encrypted text: the app opens enc and cuts it itself (D43).
    preview: str
    enc: Encrypted | None
    # Bound into an encrypted text's lock, so the app needs it to open enc (D43).
    client_msg_id: uuid.UUID
    created_at: datetime
    # "text", or "system" for a group note: then preview is empty and the app
    # writes the words from data (D37).
    kind: str
    # Who sent it, for "Ana: hi" in a group's row.
    sender_id: uuid.UUID
    sender_name: str | None
    data: dict | None
    # Deleted for everyone: the app shows "This message was deleted" (D39).
    deleted: bool


class ChatOut(BaseModel):
    """One row of the chat list."""

    id: uuid.UUID
    kind: str
    # The other person's name for direct chats.
    name: str
    # Empty (null) for a chat with no messages yet.
    last_message: LastMessageOut | None
    # The last number I can see, events included (last_message skips them). The
    # app compares it with its own copy, to catch edits and deletes it missed (D40).
    last_seq: int
    unread: int
    # The other person in a direct chat (null for groups), so the app can match
    # their live "presence" news to this row.
    other_user_id: uuid.UUID | None
    # Direct chats: is the other person online now, and when their app was
    # last seen (D22). False and null for groups (v2); null if never seen.
    online: bool
    last_seen: datetime | None
    # Groups: my role, "admin" or "member" (D37). Null for direct chats.
    role: str | None
    # I left this group or was removed: read-only, no message box (D37).
    left: bool
