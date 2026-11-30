import uuid
from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, StringConstraints, model_validator

from app.messages.models import Message

# Spaces at both ends are trimmed first, so "   " counts as empty and is refused.
MessageText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]

# An encrypted text's size limit (D43). The server can't read it, so the size
# is all it checks. 4,000 characters of text is at most 12,000 bytes in UTF-8,
# plus AES-GCM's 16-byte tag: 12,016 bytes, which is 16,024 characters of base64.
# The smallest is 1 byte of text plus the tag: 17 bytes, 24 characters.
MAX_CIPHERTEXT_CHARS = 16_024
Base64 = r"^[A-Za-z0-9+/]+={0,2}$"
Ciphertext = Annotated[str, StringConstraints(pattern=Base64, min_length=24, max_length=MAX_CIPHERTEXT_CHARS)]
# A fresh random 12-byte IV for every message and every edit: 16 characters.
Iv = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9+/]{16}$")]


class Encrypted(BaseModel):
    """An end-to-end encrypted text (D43), both ways: what the app sends, and
    what the server hands back, untouched."""

    ciphertext: Ciphertext
    iv: Iv
    # The two public keys it was locked with (from /api/keys). The server checks
    # they're both people's current keys; the app uses them to unlock it.
    sender_key_id: uuid.UUID
    recipient_key_id: uuid.UUID

    @classmethod
    def of(cls, message) -> "Encrypted | None":
        if message.ciphertext is None:
            return None
        return cls(
            ciphertext=message.ciphertext,
            iv=message.iv,
            sender_key_id=message.sender_key_id,
            recipient_key_id=message.recipient_key_id,
        )


class TextIn(BaseModel):
    """A text comes plain (body) or encrypted (enc), never both (D43)."""

    body: MessageText | None = None
    enc: Encrypted | None = None

    @model_validator(mode="after")
    def exactly_one(self):
        if (self.body is None) == (self.enc is None):
            raise ValueError("Send either body or enc")
        return self


# --- What comes in ---


class SendMessageRequest(TextIn):
    # Made by the sender's app once per message, and sent again on a retry (D9).
    client_msg_id: uuid.UUID
    # A reply to this person's status (D41): the message carries a small copy of it.
    status_id: uuid.UUID | None = None


class EditMessageRequest(TextIn):
    pass


class ReactionRequest(BaseModel):
    # The only six allowed (D39). The app's list must match these exactly.
    emoji: Literal["👍", "❤️", "😂", "😮", "😢", "🙏"]


# --- What goes out ---


class MessageOut(BaseModel):
    id: uuid.UUID
    chat_id: uuid.UUID
    seq: int
    sender_id: uuid.UUID
    # Shown above the bubble in a group (D37). Sent with each message, so a
    # message from someone who has since left still has a name.
    sender_name: str
    client_msg_id: uuid.UUID
    # Empty for an encrypted text: the words are in enc, which only the two
    # people's browsers can open (D43).
    body: str
    enc: Encrypted | None = None
    created_at: datetime
    # "text", "system" for a group note, whose words the app writes from data
    # (D37), or "file", with the file's details in data (D38).
    # "reaction", "edit" or "delete": a change to another message, not one to
    # show (D39). data has target_seq, and target is that message as it is now.
    kind: str
    data: dict | None
    edited: bool
    deleted: bool
    # Emoji → the people who picked it (D39).
    reactions: dict[str, list[uuid.UUID]]
    # The number of the last change to this message: the higher copy wins.
    state_seq: int
    # Events only. Null if this person can't see the message it points at (D37).
    target: "MessageOut | None" = None

    @classmethod
    def of(
        cls,
        message: Message,
        sender_name: str,
        reactions: dict[str, list[uuid.UUID]] | None = None,
        target: "MessageOut | None" = None,
    ) -> "MessageOut":
        return cls(
            id=message.id,
            chat_id=message.chat_id,
            seq=message.seq,
            sender_id=message.sender_id,
            sender_name=sender_name,
            client_msg_id=message.client_msg_id,
            body=message.body,
            enc=Encrypted.of(message),
            created_at=message.created_at,
            kind=message.kind,
            data=message.data,
            edited=message.edited_at is not None,
            deleted=message.deleted_at is not None,
            reactions=reactions or {},
            state_seq=message.state_seq,
            target=target,
        )


class MemberOut(BaseModel):
    """One person in the chat with their two tick bookmarks (D9)."""

    model_config = ConfigDict(from_attributes=True)

    user_id: uuid.UUID
    delivered_up_to: int
    read_up_to: int


class MessagePage(BaseModel):
    """Up to `limit` messages: newest first, or oldest first with after= (D21)."""

    messages: list[MessageOut]
    # Every number from low_seq to high_seq is settled by this page: it's in
    # messages, or it's an event whose result those messages already show (D39).
    # Without these, the numbers history leaves out would look like holes.
    # Null when the page settles nothing.
    low_seq: int | None
    high_seq: int | None
    # True if there are more past these. Normally older ones: ask again with
    # before=<smallest seq>. With after=, newer ones: ask again with after=<biggest seq>.
    has_more: bool
    # Everyone's bookmarks, so the app can draw the right ticks after a reload too.
    # In a group, only the current members: ticks wait for them alone (D37).
    members: list[MemberOut]
