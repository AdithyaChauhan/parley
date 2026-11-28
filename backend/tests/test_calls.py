import base64
import hashlib
import hmac
import json
import logging
import threading
import time
import uuid
from contextlib import contextmanager

import pytest

from app.calls import routes as call_routes
from app.calls import service
from app.config import settings
from app.notify import worker
from app.presence import service as presence


@pytest.fixture(autouse=True)
def quiet_sweeper(monkeypatch):
    """The copy's own sweeper runs every 2 s in the background. The tests end
    calls by moving the clock and sweeping themselves, so it waits instead."""
    monkeypatch.setattr(call_routes, "SWEEP_EVERY_SECONDS", 3600)


def _my_id(client, me) -> str:
    return client.get("/api/auth/me", headers=me).json()["id"]


def _start_chat(client, me, email) -> str:
    response = client.post("/api/chats/direct", json={"email": email}, headers=me)
    assert response.status_code == 201
    return response.json()["id"]


@contextmanager
def _open_line(client, me):
    """One open tab: get a ticket, open the line, read the hello."""
    ticket = client.post("/api/live/ticket", headers=me).json()["ticket"]
    with client.websocket_connect(f"/api/live?ticket={ticket}") as line:
        assert line.receive_json()["type"] == "hello"
        yield line


def _say(line, kind, **data):
    line.send_json({"type": kind, "data": {key: str(value) if isinstance(value, uuid.UUID) else value
                                           for key, value in data.items()}})


def _next(line, kind):
    """The next event of this kind on the line, skipping others (like presence)."""
    for _ in range(10):
        event = line.receive_json()
        if event["type"] == kind:
            return event["data"]
    raise AssertionError(f"no {kind}")


def _answers(line) -> list[dict]:
    """Everything the line answered to what was sent before. The line handles
    events in order, so a ping's pong comes after those answers. Reading up to
    it never waits for an event that may not come."""
    line.send_json({"type": "ping", "data": {}})
    events = []
    while (event := line.receive_json())["type"] != "pong":
        events.append(event)
    return events


def _ended(call_id, outcome) -> dict:
    return {"type": "call.ended", "data": {"call_id": str(call_id), "outcome": outcome}}


def _call_notes(client, me, chat_id) -> list[dict]:
    page = client.get(f"/api/chats/{chat_id}/messages", headers=me).json()
    return [message for message in page["messages"] if message["kind"] == "call"]


def _unread(client, me, chat_id) -> int:
    return next(chat["unread"] for chat in client.get("/api/chats", headers=me).json() if chat["id"] == chat_id)


@pytest.fixture
def people(client, sign_up):
    """Ana and Ben share a direct chat. Cara knows Ben only."""
    ana, ben, cara = sign_up("Ana"), sign_up("Ben"), sign_up("Cara")
    chat_id = _start_chat(client, ana, "ben@example.com")
    cara_chat = _start_chat(client, cara, "ben@example.com")
    return {"ana": ana, "ben": ben, "cara": cara, "chat_id": chat_id, "cara_chat": cara_chat}


def _later(monkeypatch, seconds):
    """Moves the calls' clock forward."""
    start = time.time()
    monkeypatch.setattr(service, "_now", lambda: start + seconds)


def test_ana_calls_ben_and_every_tab_of_his_rings(client, people):
    call_id = uuid.uuid4()
    with (
        _open_line(client, people["ana"]) as ana,
        _open_line(client, people["ben"]) as ben_1,
        _open_line(client, people["ben"]) as ben_2,
    ):
        _say(ana, "call.start", call_id=call_id, chat_id=people["chat_id"], video=True)
        for tab in (ben_1, ben_2):
            ring = _next(tab, "call.ring")
            assert ring["call_id"] == str(call_id)
            assert ring["caller_name"] == "Ana"
            assert ring["video"] is True
        assert service.in_call(uuid.UUID(_my_id(client, people["ben"]))) == str(call_id)


def test_a_stranger_cant_call(client, people):
    """Cara has no chat with Ana: she can't ring her through Ana and Ben's
    chat, and nobody's phone rings (D42)."""
    call_id = uuid.uuid4()
    with _open_line(client, people["cara"]) as cara, _open_line(client, people["ana"]) as ana:
        _say(cara, "call.start", call_id=call_id, chat_id=people["chat_id"], video=False)
        assert _ended(call_id, "not_allowed") in _answers(cara)
        assert not any(event["type"] == "call.ring" for event in _answers(ana))
    assert service.in_call(uuid.UUID(_my_id(client, people["ana"]))) is None
    assert presence.client.zcard(service.DEADLINES) == 0


def test_a_group_cant_be_called(client, people):
    ben_id = _my_id(client, people["ben"])
    group = client.post("/api/chats/groups", json={"name": "Trip", "user_ids": [ben_id]}, headers=people["ana"]).json()
    with _open_line(client, people["ana"]) as ana:
        call_id = uuid.uuid4()
        _say(ana, "call.start", call_id=call_id, chat_id=group["id"], video=False)
        assert _ended(call_id, "not_allowed") in _answers(ana)


def test_someone_in_a_call_is_busy(client, people):
    """Ben's phone is ringing for Ana's call, so Cara gets "busy". Ana can't
    start a second call either."""
    with _open_line(client, people["ana"]) as ana, _open_line(client, people["cara"]) as cara:
        _say(ana, "call.start", call_id=uuid.uuid4(), chat_id=people["chat_id"], video=False)
        _answers(ana)
        cara_call = uuid.uuid4()
        _say(cara, "call.start", call_id=cara_call, chat_id=people["cara_chat"], video=False)
        assert _ended(cara_call, "busy") in _answers(cara)

        again = uuid.uuid4()
        _say(ana, "call.start", call_id=again, chat_id=people["chat_id"], video=True)
        assert _ended(again, "busy") in _answers(ana)
    # A busy call leaves no note: it never rang.
    assert _call_notes(client, people["ben"], people["cara_chat"]) == []


def test_no_answer_in_30_s_is_a_missed_call_with_a_note_and_a_push(client, people, rabbit, caplog, monkeypatch):
    monkeypatch.setattr(worker, "IDLE_SECONDS", 0.1)
    caplog.set_level(logging.INFO)
    call_id = uuid.uuid4()
    with _open_line(client, people["ana"]) as ana, _open_line(client, people["ben"]) as ben:
        _say(ana, "call.start", call_id=call_id, chat_id=people["chat_id"], video=False)
        _next(ben, "call.ring")

        # 29 s: still ringing.
        _later(monkeypatch, 29)
        assert service.sweep() == 0
        # 31 s: missed.
        _later(monkeypatch, 31)
        assert service.sweep() == 1
        for line in (ana, ben):
            assert _next(line, "call.ended") == {"call_id": str(call_id), "outcome": "missed"}
            note = _next(line, "message.new")
            assert note["kind"] == "call"
            assert note["data"] == {"call_id": str(call_id), "video": False, "outcome": "missed", "duration": 0}

    # Both are free again, and Ben has one unread: the missed call.
    assert service.in_call(uuid.UUID(_my_id(client, people["ben"]))) is None
    assert _unread(client, people["ben"], people["chat_id"]) == 1
    assert _unread(client, people["ana"], people["chat_id"]) == 0

    # The push: "Missed call from Ana", with no text (D12).
    deadline = time.monotonic() + 10
    worker.consume(rabbit, should_stop=lambda: "try 1: sent" in caplog.text or time.monotonic() > deadline)
    assert "notify Ben: Missed call from Ana" in caplog.text


def test_an_answered_call_has_its_length_and_no_unread_or_push(client, people, rabbit, monkeypatch):
    call_id = uuid.uuid4()
    with _open_line(client, people["ana"]) as ana, _open_line(client, people["ben"]) as ben:
        _say(ana, "call.start", call_id=call_id, chat_id=people["chat_id"], video=True)
        _next(ben, "call.ring")
        _say(ben, "call.accept", call_id=call_id, tab_id="ben-tab")
        for line in (ana, ben):
            assert _next(line, "call.accepted") == {"call_id": str(call_id), "tab_id": "ben-tab"}

        # Offers, answers and addresses go to the other side as they are.
        _say(ana, "call.signal", call_id=call_id, signal={"kind": "offer", "sdp": "v=0"})
        assert _next(ben, "call.signal") == {"call_id": str(call_id), "signal": {"kind": "offer", "sdp": "v=0"}}

        _later(monkeypatch, 252)  # 4:12
        _say(ben, "call.end", call_id=call_id)
        assert _next(ana, "call.ended") == {"call_id": str(call_id), "outcome": "answered"}

    [note] = _call_notes(client, people["ana"], people["chat_id"])
    assert note["data"]["outcome"] == "answered"
    assert 251 <= note["data"]["duration"] <= 253
    assert _unread(client, people["ben"], people["chat_id"]) == 0
    # Nobody is told about a call they were in.
    assert rabbit.queue_declare("notify.wait", passive=True).method.message_count == 0


def test_the_first_tab_to_answer_takes_the_call(client, people):
    call_id = uuid.uuid4()
    with (
        _open_line(client, people["ana"]) as ana,
        _open_line(client, people["ben"]) as ben_1,
        _open_line(client, people["ben"]) as ben_2,
    ):
        _say(ana, "call.start", call_id=call_id, chat_id=people["chat_id"], video=False)
        _next(ben_1, "call.ring")
        _next(ben_2, "call.ring")
        _say(ben_1, "call.accept", call_id=call_id, tab_id="tab-1")
        # Every tab hears tab 1 took it, so tab 2 stops ringing.
        for line in (ana, ben_1, ben_2):
            assert _next(line, "call.accepted")["tab_id"] == "tab-1"
        _say(ben_2, "call.accept", call_id=call_id, tab_id="tab-2")
        assert _ended(call_id, "gone") in _answers(ben_2)


def test_one_note_per_call_however_it_ends(client, people, monkeypatch):
    """Hang up from both sides at once, and the timer runs out too: exactly one
    of them ends the call, so one "ended" goes out and one note is written."""
    call_id = uuid.uuid4()
    ana_id, ben_id = uuid.UUID(_my_id(client, people["ana"])), uuid.UUID(_my_id(client, people["ben"]))
    assert service.start(ana_id, call_id, uuid.UUID(people["chat_id"]), False) is None
    _later(monkeypatch, 40)
    ended = []
    real_publish = service.bus.publish

    def counting_publish(people_ids, event):
        if event["type"] == "call.ended":
            ended.append(event)
        real_publish(people_ids, event)

    monkeypatch.setattr(service.bus, "publish", counting_publish)

    wins = []
    ends = [lambda: service.hang_up(ana_id, call_id), lambda: service.decline(ben_id, call_id),
            lambda: service.sweep() > 0] * 3
    threads = [threading.Thread(target=lambda end=end: wins.append(end())) for end in ends]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert wins.count(True) == 1
    assert len(ended) == 1
    assert len(_call_notes(client, people["ana"], people["chat_id"])) == 1
    # A second hang-up later changes nothing either.
    assert service.hang_up(ana_id, call_id) is False
    assert len(_call_notes(client, people["ana"], people["chat_id"])) == 1


def test_a_decline_and_a_caller_giving_up(client, people):
    ana_id, ben_id = uuid.UUID(_my_id(client, people["ana"])), uuid.UUID(_my_id(client, people["ben"]))
    chat_id = uuid.UUID(people["chat_id"])

    declined, gave_up = uuid.uuid4(), uuid.uuid4()
    service.start(ana_id, declined, chat_id, False)
    assert service.decline(ben_id, declined)
    service.start(ana_id, gave_up, chat_id, True)
    assert service.hang_up(ana_id, gave_up)

    notes = {note["data"]["call_id"]: note["data"]["outcome"] for note in _call_notes(client, people["ben"], people["chat_id"])}
    assert notes == {str(declined): "declined", str(gave_up): "missed"}
    # Only the missed one counts as unread: Ben saw the one he declined.
    assert _unread(client, people["ben"], people["chat_id"]) == 1


def test_only_the_two_people_can_pass_signals_or_end_it(client, people):
    call_id = uuid.uuid4()
    ana_id, cara_id = uuid.UUID(_my_id(client, people["ana"])), uuid.UUID(_my_id(client, people["cara"]))
    service.start(ana_id, call_id, uuid.UUID(people["chat_id"]), False)
    assert service.signal(cara_id, call_id, {"kind": "offer"}) is False
    assert service.hang_up(cara_id, call_id) is False
    assert service.alive(cara_id, call_id) is False
    assert service.in_call(ana_id) == str(call_id)


def test_an_answered_call_where_both_go_quiet_ends_by_itself(client, people, monkeypatch):
    """Both tabs crash mid-call: 90 s after the last "still here", the call ends
    and the note keeps its length up to then."""
    call_id = uuid.uuid4()
    ana_id, ben_id = uuid.UUID(_my_id(client, people["ana"])), uuid.UUID(_my_id(client, people["ben"]))
    service.start(ana_id, call_id, uuid.UUID(people["chat_id"]), False)
    assert service.accept(ben_id, call_id, "tab")
    _later(monkeypatch, 60)
    assert service.alive(ana_id, call_id)
    _later(monkeypatch, 140)
    assert service.sweep() == 0  # 80 s since the last "still here"
    _later(monkeypatch, 151)
    assert service.sweep() == 1

    [note] = _call_notes(client, people["ana"], people["chat_id"])
    assert note["data"]["outcome"] == "answered"
    assert 59 <= note["data"]["duration"] <= 61
    assert service.alive(ana_id, call_id) is False


def test_still_here_on_an_ended_call_tells_that_tab(client, people):
    with _open_line(client, people["ana"]) as ana:
        call_id = uuid.uuid4()
        _say(ana, "call.alive", call_id=call_id)
        assert _ended(call_id, "gone") in _answers(ana)


def test_starting_calls_has_a_limit(client, people):
    ana_id = uuid.UUID(_my_id(client, people["ana"]))
    chat_id = uuid.UUID(people["chat_id"])
    for _ in range(10):
        call_id = uuid.uuid4()
        assert service.start(ana_id, call_id, chat_id, False) is None
        service.hang_up(ana_id, call_id)
    assert service.start(ana_id, uuid.uuid4(), chat_id, False) == "limit"


def test_a_resent_start_rings_once(client, people):
    call_id = uuid.uuid4()
    ana_id = uuid.UUID(_my_id(client, people["ana"]))
    assert service.start(ana_id, call_id, uuid.UUID(people["chat_id"]), False) is None
    # The same call again, after a reconnect: not "busy" with itself.
    assert service.start(ana_id, call_id, uuid.UUID(people["chat_id"]), False) is None
    assert presence.client.zcard(service.DEADLINES) == 1


def test_turn_logins_are_signed_and_run_out_in_an_hour(client, people, monkeypatch):
    # No relay set up (the laptop): no login, and calls connect directly.
    assert client.get("/api/calls/turn", headers=people["ana"]).json()["enabled"] is False
    assert client.get("/api/calls/turn").status_code == 401

    monkeypatch.setattr(settings, "turn_secret", "test-secret")
    before = int(time.time())
    login = client.get("/api/calls/turn", headers=people["ana"]).json()
    runs_out, user_id = login["username"].split(":")
    assert user_id == _my_id(client, people["ana"])
    # About an hour from now, and not more: coturn refuses it after that time.
    assert before + 3600 <= int(runs_out) <= int(time.time()) + 3600
    assert login["expires_in"] == 3600
    # The password is the secret's signature of the username, as coturn checks it.
    expected = hmac.new(b"test-secret", login["username"].encode(), hashlib.sha1).digest()
    assert login["credential"] == base64.b64encode(expected).decode()

    # An old login carries an old time, so the relay refuses it once that passes.
    old = call_routes.turn_login(uuid.uuid4(), now=before - 7200)
    assert int(old.username.split(":")[0]) < before
    # The secret never travels: it's nowhere in the answer.
    assert "test-secret" not in json.dumps(login)
