import uuid

from fastapi import APIRouter, Depends, HTTPException, status

from app.auth.deps import get_current_user
from app.auth.models import User
from app.chats.service import partner_ids
from app.db import SessionLocal
from app.keys.models import UserKey
from app.keys.schemas import CurrentKeyOut, KeyOut, NewKeyRequest
from app.keys.service import current_key, may_fetch
from app.limits import service as limits
from app.live import bus

router = APIRouter(prefix="/keys", tags=["keys"])


def _not_found() -> HTTPException:
    # The same 404 for "no such person" and "not your partner", so a stranger
    # can't tell whether an id is real.
    return HTTPException(status.HTTP_404_NOT_FOUND, "Key not found")


@router.post("", response_model=KeyOut, status_code=status.HTTP_201_CREATED)
def publish_my_key(body: NewKeyRequest, me: User = Depends(get_current_user)):
    """A new login's public key. It replaces my current one (D43): only the
    newest key gets new messages."""
    # A new key shows "security code changed" to everyone I talk to, so a flood
    # of them is refused (D24).
    limits.enforce(limits.KEY_PUBLISH, me.id)
    with SessionLocal() as db:
        key = UserKey(user_id=me.id, public_key=body.public_key)
        db.add(key)
        db.commit()
        out = KeyOut.model_validate(key)
        people = partner_ids(db, me.id)
    # A thin hint, like a status event (D41): my partners fetch my key again and
    # compare it themselves, and my other browsers learn they were replaced.
    # The app never trusts the server's word that a key changed (D43).
    bus.publish([*people, me.id], {"type": "key", "data": {"user_id": str(me.id)}})
    return out


@router.get("/{user_id}", response_model=CurrentKeyOut)
def their_current_key(user_id: uuid.UUID, me: User = Depends(get_current_user)):
    """Someone's current key: mine, or a direct-chat partner's. Null if they
    don't have one yet."""
    with SessionLocal() as db:
        if not may_fetch(db, me.id, user_id):
            raise _not_found()
        key = current_key(db, user_id)
        return CurrentKeyOut(key=None if key is None else KeyOut.model_validate(key))


@router.get("/id/{key_id}", response_model=KeyOut)
def one_key(key_id: uuid.UUID, me: User = Depends(get_current_user)):
    """One key by its id, also an older one: a message names the two keys it was
    locked with, so the app needs them to open older messages. Only for its
    owner and their direct-chat partners, like the current key."""
    with SessionLocal() as db:
        key = db.get(UserKey, key_id)
        if key is None or not may_fetch(db, me.id, key.user_id):
            raise _not_found()
        return KeyOut.model_validate(key)
