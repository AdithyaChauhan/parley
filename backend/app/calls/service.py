"""1:1 voice and video calls (D42). The server never touches the sound or the
picture: it checks who may call whom, passes the browsers' signals along, keeps
who is in a call in Redis, and leaves one "call" note in the chat at the end.

What lives in Redis, per call:
- call:<id>          a hash: caller, callee, chat, voice or video, when it
                     started, when (and in which tab) it was answered
- call:busy:<user>   that person's call, so a second call gets "busy"
- calls:deadlines    one sorted set for every call: the time it ends by itself.
                     Ringing: 30 s after the start. Answered: 90 s after the
                     last "still here" from either side.

Every way a call ends (hang up, decline, a timer running out) first takes it
out of calls:deadlines. Only one of them can, so a call gets exactly one note,
even with two backend copies racing.

These functions are normal (sync) code: the live line runs them in a worker
thread, like a bookmark (D15)."""

import logging
import time
import uuid

import redis
from fastapi import HTTPException
from sqlalchemy import select

from app.auth.models import User
from app.chats.models import Chat, ChatMember
from app.db import SessionLocal
from app.limits import service as limits
from app.live import bus
from app.messages.schemas import MessageOut
from app.messages.service import NotAMember, add_message
from app.notify import publisher as notify
from app.presence import service as presence

log = logging.getLogger(__name__)

# No answer within this long is a missed call (D42).
RING_SECONDS = 30
# An answered call ends by itself if neither side says "still here" for this
# long. The apps say it every 20 s, so a live line can drop for over a minute
# and the call keeps going.
ALIVE_SECONDS = 90
# The hash outlives any call (a timer ends every call well before this).
CALL_KEEP_SECONDS = 6 * 60 * 60

DEADLINES = "calls:deadlines"


def _now() -> float:
    """A real clock time, so every backend copy agrees on it. Tests swap this."""
    return time.time()


def _call_key(call_id: uuid.UUID | str) -> str:
    return f"call:{call_id}"


def _busy_key(user_id: uuid.UUID | str) -> str:
    return f"call:busy:{user_id}"


# Each script runs inside Redis in one go, with nothing else in between, so
# "is anyone busy? then make them both busy" can't be split by another call.

# KEYS: caller's busy, callee's busy, the call, the deadlines.
# ARGV: call id, caller, callee, chat, video, now, ring deadline, busy timer.
_START = presence.client.register_script("""
if redis.call('EXISTS', KEYS[3]) == 1 then return 2 end
if redis.call('EXISTS', KEYS[1]) == 1 or redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[8])
redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[8])
redis.call('HSET', KEYS[3], 'caller', ARGV[2], 'callee', ARGV[3], 'chat_id', ARGV[4],
  'video', ARGV[5], 'started', ARGV[6], 'answered', '', 'tab', '', 'alive', ARGV[6])
redis.call('EXPIRE', KEYS[3], 21600)
redis.call('ZADD', KEYS[4], ARGV[7], ARGV[1])
return 1
""")

# KEYS: the call, the deadlines. ARGV: me, my tab, now, new deadline, call id.
# Only the callee, only while it's still ringing, and only once.
_ACCEPT = presence.client.register_script("""
if not redis.call('ZSCORE', KEYS[2], ARGV[5]) then return 0 end
local callee = redis.call('HGET', KEYS[1], 'callee')
local answered = redis.call('HGET', KEYS[1], 'answered')
if callee ~= ARGV[1] or answered ~= '' then return 0 end
redis.call('HSET', KEYS[1], 'answered', ARGV[3], 'tab', ARGV[2], 'alive', ARGV[3])
redis.call('ZADD', KEYS[2], ARGV[4], ARGV[5])
return 1
""")

# KEYS: the call, the deadlines. ARGV: me, now, new deadline, call id, busy timer.
# 1 = the call goes on, 0 = no such call (it ended).
_ALIVE = presence.client.register_script("""
if not redis.call('ZSCORE', KEYS[2], ARGV[4]) then return 0 end
local caller = redis.call('HGET', KEYS[1], 'caller')
local callee = redis.call('HGET', KEYS[1], 'callee')
if ARGV[1] ~= caller and ARGV[1] ~= callee then return 0 end
if redis.call('HGET', KEYS[1], 'answered') == '' then return 1 end
redis.call('HSET', KEYS[1], 'alive', ARGV[2])
redis.call('ZADD', KEYS[2], ARGV[3], ARGV[4])
redis.call('EXPIRE', 'call:busy:' .. caller, ARGV[5])
redis.call('EXPIRE', 'call:busy:' .. callee, ARGV[5])
return 1
""")

# KEYS: the deadlines. ARGV: call id, latest deadline allowed.
# Takes the call out of the deadlines, if it's there and due by then. Only one
# caller of this ever gets 1 for a call: that one writes the note.
_CLAIM = presence.client.register_script("""
local deadline = redis.call('ZSCORE', KEYS[1], ARGV[1])
if not deadline or tonumber(deadline) > tonumber(ARGV[2]) then return 0 end
redis.call('ZREM', KEYS[1], ARGV[1])
return 1
""")

# KEYS: a busy key. ARGV: call id. Frees the person only if it's still this call.
_FREE = presence.client.register_script("""
if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end
return 1
""")

# "Any time at all", for a hang-up: far later than any deadline.
_ANY_TIME = 10**12


def _call(call_id: uuid.UUID) -> dict[str, str]:
    return presence.client.hgetall(_call_key(call_id))


def _partner_in_direct_chat(chat_id: uuid.UUID, me_id: uuid.UUID) -> tuple[uuid.UUID, str] | None:
    """The other person, if this is a direct chat I'm in, and my name.
    Only direct-chat partners can call each other (D42)."""
    with SessionLocal() as db:
        chat = db.get(Chat, chat_id)
        if chat is None or chat.kind != "direct":
            return None
        members = list(db.scalars(select(ChatMember.user_id).where(ChatMember.chat_id == chat_id)))
        if me_id not in members or len(members) != 2:
            return None
        other = next(member for member in members if member != me_id)
        name = db.scalar(select(User.name).where(User.id == me_id)) or ""
    return other, name


def start(me_id: uuid.UUID, call_id: uuid.UUID, chat_id: uuid.UUID, video: bool) -> str | None:
    """Ana calls Ben. Returns None if Ben's tabs are ringing now, or why not:
    "not_allowed", "busy" or "limit". Sending the same call again does nothing."""
    try:
        # D24-style: a flood of calls is turned away before anything else.
        limits.enforce(limits.CALL_START, me_id)
    except HTTPException:
        return "limit"
    found = _partner_in_direct_chat(chat_id, me_id)
    if found is None:
        return "not_allowed"
    callee_id, my_name = found

    now = _now()
    started = _START(
        keys=[_busy_key(me_id), _busy_key(callee_id), _call_key(call_id), DEADLINES],
        args=[str(call_id), str(me_id), str(callee_id), str(chat_id), int(video), now, now + RING_SECONDS,
              RING_SECONDS + ALIVE_SECONDS],
    )
    if started == 2:
        return None  # a resend of a call that already exists: nothing new
    if started == 0:
        return "busy"

    # Every open tab of Ben's rings (D42). Nothing is saved yet: the note comes at the end.
    ring = {"call_id": str(call_id), "chat_id": str(chat_id), "caller_id": str(me_id), "caller_name": my_name,
            "video": video}
    bus.publish([callee_id], {"type": "call.ring", "data": ring})
    return None


def accept(me_id: uuid.UUID, call_id: uuid.UUID, tab_id: str) -> bool:
    """Ben answers in one tab. The first tab wins: everyone hears which one, so
    Ben's other tabs stop ringing and Ana's tab starts the connection."""
    now = _now()
    if not _ACCEPT(keys=[_call_key(call_id), DEADLINES], args=[str(me_id), tab_id, now, now + ALIVE_SECONDS,
                                                               str(call_id)]):
        return False
    call = _call(call_id)
    accepted = {"type": "call.accepted", "data": {"call_id": str(call_id), "tab_id": tab_id}}
    bus.publish([uuid.UUID(call["caller"]), me_id], accepted)
    return True


def alive(me_id: uuid.UUID, call_id: uuid.UUID) -> bool:
    """One side says "still here" (every 20 s). False if the call is over,
    so that tab can stop too."""
    now = _now()
    return bool(_ALIVE(keys=[_call_key(call_id), DEADLINES],
                       args=[str(me_id), now, now + ALIVE_SECONDS, str(call_id), RING_SECONDS + ALIVE_SECONDS]))


def signal(me_id: uuid.UUID, call_id: uuid.UUID, data: dict) -> bool:
    """An offer, an answer or a network address (ICE candidate) for the other
    browser. Passed along as it is: the server only checks who it's from (D42)."""
    if presence.client.zscore(DEADLINES, str(call_id)) is None:
        return False
    call = _call(call_id)
    parties = {call.get("caller"), call.get("callee")}
    if str(me_id) not in parties:
        return False
    other = next(party for party in parties if party != str(me_id))
    bus.publish([uuid.UUID(other)], {"type": "call.signal", "data": {"call_id": str(call_id), "signal": data}})
    return True


def decline(me_id: uuid.UUID, call_id: uuid.UUID) -> bool:
    """Ben taps decline while it rings. Ignored once it's answered."""
    call = _call(call_id)
    if call.get("callee") != str(me_id) or call.get("answered"):
        return False
    return _finish(call_id, _ANY_TIME, "declined")


def hang_up(me_id: uuid.UUID, call_id: uuid.UUID) -> bool:
    """Either side ends the call. Before an answer, the caller giving up is a
    missed call and the callee hanging up is a decline."""
    call = _call(call_id)
    if str(me_id) not in (call.get("caller"), call.get("callee")):
        return False
    if call.get("answered"):
        why = "answered"
    else:
        why = "missed" if call.get("caller") == str(me_id) else "declined"
    return _finish(call_id, _ANY_TIME, why)


def sweep() -> int:
    """Ends every call whose timer ran out: no answer in 30 s (missed), or an
    answered call where both sides went quiet. Each backend copy runs this
    every 2 s; claiming makes sure only one copy writes each note."""
    now = _now()
    ended = 0
    for call_id in presence.client.zrangebyscore(DEADLINES, "-inf", now):
        if _finish(uuid.UUID(call_id), now, None):
            ended += 1
    return ended


def _finish(call_id: uuid.UUID, due_by: float, why: str | None) -> bool:
    """Ends one call, once: frees both people, writes its note and tells both.
    why=None means its timer ran out. False if someone else ended it first."""
    if not _CLAIM(keys=[DEADLINES], args=[str(call_id), due_by]):
        return False
    call = _call(call_id)
    presence.client.delete(_call_key(call_id))
    if not call:
        return False  # the details are gone: nothing to write
    caller, callee = uuid.UUID(call["caller"]), uuid.UUID(call["callee"])
    for person in (caller, callee):
        _FREE(keys=[_busy_key(person)], args=[str(call_id)])

    if call["answered"]:
        outcome = "answered"
        # Up to now, or up to the last "still here" if both sides went quiet.
        end = _now() if why is not None else float(call["alive"])
        duration = max(0, round(end - float(call["answered"])))
    else:
        outcome = "declined" if why == "declined" else "missed"
        duration = 0

    ended = {"call_id": str(call_id), "outcome": outcome}
    bus.publish([caller, callee], {"type": "call.ended", "data": ended})
    _write_note(call_id, call, outcome, duration)
    return True


def _write_note(call_id: uuid.UUID, call: dict[str, str], outcome: str, duration: int) -> None:
    """One "call" note per call in the chat (D42), from the caller. The call id
    is its client_msg_id, so the database itself refuses a second note (D18)."""
    caller, callee = uuid.UUID(call["caller"]), uuid.UUID(call["callee"])
    chat_id = uuid.UUID(call["chat_id"])
    data = {"call_id": str(call_id), "video": call["video"] == "1", "outcome": outcome, "duration": duration}
    with SessionLocal() as db:
        name = db.scalar(select(User.name).where(User.id == caller)) or ""
        try:
            saved, created = add_message(db, chat_id, caller, call_id, "", kind="call", data=data)
        except (NotAMember, ValueError):
            log.warning("No note for call %s: the chat or member is gone", call_id)
            return
        message = MessageOut.of(saved, name)
    if not created:
        return
    # Saved first (D9), then pushed like any message.
    bus.publish([caller, callee], {"type": "message.new", "data": message.model_dump(mode="json")})
    if outcome == "missed":
        # "Missed call from Ana", with no text (D12, D26). An answered or
        # declined call notifies nobody: they were there.
        notify.publish(message, [callee])


def in_call(user_id: uuid.UUID) -> str | None:
    """This person's call id, if they're in one. For tests and checks."""
    try:
        return presence.client.get(_busy_key(user_id))
    except redis.RedisError:
        return None
