import asyncio
import base64
import hashlib
import hmac
import json
import logging
import time
import uuid

import anyio.to_thread
import redis
from fastapi import APIRouter, Depends, WebSocket
from pydantic import BaseModel, Field, ValidationError

from app.auth.deps import get_current_user
from app.auth.models import User
from app.calls import service
from app.config import settings

log = logging.getLogger(__name__)

router = APIRouter(prefix="/calls", tags=["calls"])

# How long a relay login works (D42). The app asks for a new one for each call.
TURN_LOGIN_SECONDS = 60 * 60
# The relay's port, on the same host as the site (coturn, D42).
TURN_PORT = 3478
# An offer with every network address fits easily. Anything bigger is refused.
MAX_SIGNAL_BYTES = 16_000
# How often each backend copy looks for calls whose timer ran out.
SWEEP_EVERY_SECONDS = 2


class TurnLogin(BaseModel):
    """A short-lived login for the relay. Empty (enabled false) where there's
    no relay, like the laptop: calls there connect directly (D42)."""

    enabled: bool
    username: str = ""
    credential: str = ""
    port: int = TURN_PORT
    expires_in: int = 0


def turn_login(user_id: uuid.UUID, now: float | None = None) -> TurnLogin:
    """coturn's use-auth-secret: the username is "<runs out at>:<who>", and the
    password is a signature of it made with the secret the relay also knows. The
    relay checks the signature and the time itself, so nothing is stored."""
    if not settings.turn_secret:
        return TurnLogin(enabled=False)
    runs_out = int(now if now is not None else time.time()) + TURN_LOGIN_SECONDS
    username = f"{runs_out}:{user_id}"
    signature = hmac.new(settings.turn_secret.encode(), username.encode(), hashlib.sha1).digest()
    return TurnLogin(enabled=True, username=username, credential=base64.b64encode(signature).decode(),
                     expires_in=TURN_LOGIN_SECONDS)


@router.get("/turn", response_model=TurnLogin)
def new_turn_login(me: User = Depends(get_current_user)):
    return turn_login(me.id)


# What the app sends on the live line about a call. Every one carries the call's id (D42).


class CallStartIn(BaseModel):
    call_id: uuid.UUID  # made by the caller's app, like a client_msg_id
    chat_id: uuid.UUID
    video: bool


class CallIn(BaseModel):
    call_id: uuid.UUID


class CallAcceptIn(BaseModel):
    call_id: uuid.UUID
    # Which tab answered: the others stop ringing (D42). Named by the app.
    tab_id: str = Field(min_length=1, max_length=64)


class CallSignalIn(BaseModel):
    call_id: uuid.UUID
    signal: dict


def _on_call_event(user_id: uuid.UUID, kind: str, data: dict) -> dict | None:
    """One call event from the app, in a worker thread. Returns an answer for
    the tab that sent it, if it needs one."""
    if kind == "call.start":
        start = CallStartIn.model_validate(data)
        why_not = service.start(user_id, start.call_id, start.chat_id, start.video)
        if why_not is not None:
            # Only the caller's tab hears why: Ben never knew it rang.
            return {"type": "call.ended", "data": {"call_id": str(start.call_id), "outcome": why_not}}
        return None
    if kind == "call.accept":
        accept = CallAcceptIn.model_validate(data)
        if not service.accept(user_id, accept.call_id, accept.tab_id):
            # Too late: another tab took it, or it stopped ringing.
            return {"type": "call.ended", "data": {"call_id": str(accept.call_id), "outcome": "gone"}}
        return None
    if kind == "call.signal":
        signal = CallSignalIn.model_validate(data)
        if len(json.dumps(signal.signal)) <= MAX_SIGNAL_BYTES:
            service.signal(user_id, signal.call_id, signal.signal)
        return None

    call_id = CallIn.model_validate(data).call_id
    if kind == "call.alive" and not service.alive(user_id, call_id):
        # The call ended while this tab wasn't listening (its line was down).
        return {"type": "call.ended", "data": {"call_id": str(call_id), "outcome": "gone"}}
    if kind == "call.decline":
        service.decline(user_id, call_id)
    elif kind == "call.end":
        service.hang_up(user_id, call_id)
    return None


async def on_live_event(user_id: uuid.UUID, websocket: WebSocket, kind: str, data: dict) -> None:
    """A call event from the live line (live/routes.py). A broken one is
    ignored, like any event there."""
    try:
        answer = await anyio.to_thread.run_sync(_on_call_event, user_id, kind, data)
    except ValidationError:
        return
    except redis.RedisError:
        # Calls live in Redis: without it, the call can't start or go on.
        log.warning("Redis is down, dropped a %s event", kind)
        answer = None
        if "call_id" in data:
            answer = {"type": "call.ended", "data": {"call_id": str(data["call_id"]), "outcome": "unavailable"}}
    if answer is not None:
        await websocket.send_json(answer)


async def sweep_forever() -> None:
    """Runs in the background for the copy's whole life (main.py): ends calls
    nobody answered in 30 s, and answered calls where both sides went quiet."""
    while True:
        await asyncio.sleep(SWEEP_EVERY_SECONDS)
        try:
            await anyio.to_thread.run_sync(service.sweep)
        except Exception:
            # Redis or the database is down: the next round tries again.
            log.warning("Call sweep failed, trying again in %s s", SWEEP_EVERY_SECONDS)
