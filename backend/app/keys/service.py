"""End-to-end encryption's rules on the server (D43).

The server never sees a private key and never reads a message. It only keeps
the public keys, and checks that an encrypted text is locked with the two
current keys, so a message isn't sent to a key nobody holds any more.
"""

import uuid

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.chats.models import Chat, ChatMember
from app.chats.service import direct_key
from app.keys.models import UserKey

# The app matches these exact words to know what to do next (useOutbox.ts).
# My key isn't my newest one: another browser logged in after this one.
KEY_REPLACED = "Your key was replaced by a newer login"
# The partner logged in again: fetch their new key and lock it again.
PARTNER_KEY_CHANGED = "Their key changed"
# Both have keys, so a plain text is refused: everything new is encrypted.
ENCRYPTION_REQUIRED = "This chat is end-to-end encrypted"


def current_key(db: Session, user_id: uuid.UUID) -> UserKey | None:
    """This person's newest key. None if they haven't logged in since T41."""
    return db.scalar(
        select(UserKey).where(UserKey.user_id == user_id).order_by(UserKey.created_at.desc()).limit(1)
    )


def may_fetch(db: Session, viewer_id: uuid.UUID, owner_id: uuid.UUID) -> bool:
    """Only the owner, or someone who shares a direct chat with them, may fetch
    their keys (D43). Sharing only a group isn't enough: groups aren't encrypted."""
    if viewer_id == owner_id:
        return True
    key = direct_key(viewer_id, owner_id)
    return db.scalar(select(Chat.id).where(Chat.direct_key == key)) is not None


def _conflict(detail: str) -> HTTPException:
    return HTTPException(status.HTTP_409_CONFLICT, detail)


def check_text(db: Session, chat_id: uuid.UUID, sender_id: uuid.UUID, enc) -> None:
    """A new or edited text may be saved as it came: plain (enc is None) or
    encrypted (enc names the two keys). Raises an HTTPException if not.

    - Groups are never encrypted (D43).
    - A direct chat where both people have a key: encrypted, with both
      people's current keys.
    - A direct chat where someone has no key yet: plain, and the chat says so.
    """
    encrypted = enc is not None
    chat = db.get(Chat, chat_id)
    if chat is None or chat.kind != "direct":
        if encrypted:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "Only direct chats are end-to-end encrypted")
        return

    other_id = db.scalar(
        select(ChatMember.user_id).where(ChatMember.chat_id == chat_id, ChatMember.user_id != sender_id)
    )
    mine, theirs = current_key(db, sender_id), current_key(db, other_id)
    if not encrypted:
        if mine is not None and theirs is not None:
            raise _conflict(ENCRYPTION_REQUIRED)
        return
    if mine is None or enc.sender_key_id != mine.id:
        raise _conflict(KEY_REPLACED)
    if theirs is None or enc.recipient_key_id != theirs.id:
        raise _conflict(PARTNER_KEY_CHANGED)
