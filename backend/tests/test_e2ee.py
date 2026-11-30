"""End-to-end encryption for 1:1 text (D43): what the server keeps and checks.

The server never sees a private key or a readable word of an encrypted text.
These tests use made-up keys and ciphertext: the server only checks shapes,
sizes and which keys are current, so it can't tell them from real ones.
"""

import base64
import os
import uuid

import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError

from app.db import SessionLocal
from app.keys import service as keys
from app.live import bus
from app.messages.models import Message
from app.messages.schemas import MAX_CIPHERTEXT_CHARS


def _b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode()


def _public_key() -> str:
    # The shape of a raw P-256 public key: 0x04 and 64 bytes.
    return _b64(b"\x04" + os.urandom(64))


def _my_id(client, me) -> str:
    return client.get("/api/auth/me", headers=me).json()["id"]


def _new_key(client, me) -> str:
    response = client.post("/api/keys", json={"public_key": _public_key()}, headers=me)
    assert response.status_code == 201
    return response.json()["id"]


def _start_chat(client, me, email) -> str:
    response = client.post("/api/chats/direct", json={"email": email}, headers=me)
    assert response.status_code == 201
    return response.json()["id"]


def _enc(sender_key: str, recipient_key: str, size: int = 40) -> dict:
    return {
        "ciphertext": _b64(os.urandom(size)),
        "iv": _b64(os.urandom(12)),
        "sender_key_id": sender_key,
        "recipient_key_id": recipient_key,
    }


def _send(client, me, chat_id, **text):
    return client.post(
        f"/api/chats/{chat_id}/messages", json={"client_msg_id": str(uuid.uuid4()), **text}, headers=me
    )


def _row(chat_id: str, seq: int) -> Message:
    with SessionLocal() as db:
        return db.scalar(select(Message).where(Message.chat_id == uuid.UUID(chat_id), Message.seq == seq))


@pytest.fixture
def pair(client, sign_up):
    """Ana and Ben in a direct chat, both with a key."""
    ana, ben = sign_up("Ana"), sign_up("Ben")
    chat_id = _start_chat(client, ana, "ben@example.com")
    return {"ana": ana, "ben": ben, "chat": chat_id, "ana_key": _new_key(client, ana), "ben_key": _new_key(client, ben)}


# --- Who may fetch a key ---


def test_only_direct_chat_partners_can_fetch_a_key(client, sign_up):
    ana, ben, cara, dev = sign_up("Ana"), sign_up("Ben"), sign_up("Cara"), sign_up("Dev")
    ana_id = _my_id(client, ana)
    _start_chat(client, ana, "ben@example.com")
    # Cara only shares a group with Ana. Groups aren't encrypted, so that isn't enough.
    group = client.post(
        "/api/chats/groups", json={"name": "Trip", "emails": ["cara@example.com"], "user_ids": []}, headers=ana
    )
    assert group.status_code == 201
    key_id = _new_key(client, ana)

    # Ana herself and Ben (a partner) get it, now and by its id.
    for who in (ana, ben):
        current = client.get(f"/api/keys/{ana_id}", headers=who)
        assert current.status_code == 200
        assert current.json()["key"]["id"] == key_id
        assert client.get(f"/api/keys/id/{key_id}", headers=who).status_code == 200

    # Cara (group only), Dev (a stranger) and nobody logged in get the same 404 as a made-up id.
    for who in (cara, dev):
        assert client.get(f"/api/keys/{ana_id}", headers=who).status_code == 404
        assert client.get(f"/api/keys/id/{key_id}", headers=who).status_code == 404
        assert client.get(f"/api/keys/{uuid.uuid4()}", headers=who).status_code == 404
    assert client.get(f"/api/keys/{ana_id}").status_code == 401


def test_an_old_key_by_id_follows_the_same_rule(client, pair, sign_up):
    """A key fetched by its id is checked against its owner, not the asker."""
    dev = sign_up("Dev")
    assert client.get(f"/api/keys/id/{pair['ana_key']}", headers=pair["ben"]).status_code == 200
    assert client.get(f"/api/keys/id/{pair['ana_key']}", headers=dev).status_code == 404
    assert client.get(f"/api/keys/id/{uuid.uuid4()}", headers=pair["ben"]).status_code == 404


def test_no_key_yet_is_null_and_a_new_login_replaces_it(client, sign_up):
    ana, ben = sign_up("Ana"), sign_up("Ben")
    ana_id = _my_id(client, ana)
    _start_chat(client, ana, "ben@example.com")
    assert client.get(f"/api/keys/{ana_id}", headers=ben).json() == {"key": None}

    first = _new_key(client, ana)
    second = _new_key(client, ana)
    assert client.get(f"/api/keys/{ana_id}", headers=ben).json()["key"]["id"] == second
    # The old one still opens by id: older messages name it.
    assert client.get(f"/api/keys/id/{first}", headers=ben).status_code == 200


@pytest.mark.parametrize(
    "public_key",
    ["not base64!", _b64(b"\x04" + os.urandom(32)), _b64(b"\x02" + os.urandom(64)), _b64(b"\x04" + os.urandom(65))],
)
def test_a_key_that_isnt_a_raw_p256_key_is_refused(client, sign_up, public_key):
    ana = sign_up("Ana")
    assert client.post("/api/keys", json={"public_key": public_key}, headers=ana).status_code == 422


def test_a_new_key_tells_partners_and_my_own_tabs(client, sign_up, monkeypatch):
    ana, ben, cara = sign_up("Ana"), sign_up("Ben"), sign_up("Cara")
    _start_chat(client, ana, "ben@example.com")
    sent = []
    monkeypatch.setattr(bus, "publish", lambda users, event: sent.append((set(users), event)))
    _new_key(client, ana)
    ana_id = _my_id(client, ana)
    ben_id = _my_id(client, ben)
    assert sent == [({uuid.UUID(ana_id), uuid.UUID(ben_id)}, {"type": "key", "data": {"user_id": ana_id}})]
    assert _my_id(client, cara) not in {str(u) for u in sent[0][0]}


def test_new_keys_are_limited(client, sign_up):
    ana = sign_up("Ana")
    for _ in range(10):
        _new_key(client, ana)
    refused = client.post("/api/keys", json={"public_key": _public_key()}, headers=ana)
    assert refused.status_code == 429


# --- Encrypted texts ---


def test_the_server_never_stores_text_for_an_encrypted_message(client, pair):
    enc = _enc(pair["ana_key"], pair["ben_key"])
    sent = _send(client, pair["ana"], pair["chat"], enc=enc)
    assert sent.status_code == 201
    assert sent.json()["body"] == ""
    assert sent.json()["enc"] == enc

    row = _row(pair["chat"], 1)
    assert row.body == ""
    assert (row.ciphertext, row.iv) == (enc["ciphertext"], enc["iv"])
    assert (str(row.sender_key_id), str(row.recipient_key_id)) == (pair["ana_key"], pair["ben_key"])

    # History, catch-up and the chat list hand the ciphertext back, untouched.
    history = client.get(f"/api/chats/{pair['chat']}/messages", headers=pair["ben"]).json()
    assert history["messages"][0]["enc"] == enc
    catch_up = client.get(f"/api/chats/{pair['chat']}/messages?after=0", headers=pair["ben"]).json()
    assert catch_up["messages"][0]["enc"] == enc
    last = client.get("/api/chats", headers=pair["ben"]).json()[0]["last_message"]
    assert last["preview"] == "" and last["enc"] == enc
    assert last["client_msg_id"] == sent.json()["client_msg_id"]


def test_the_database_refuses_text_next_to_a_ciphertext(client, pair):
    _send(client, pair["ana"], pair["chat"], enc=_enc(pair["ana_key"], pair["ben_key"]))
    with SessionLocal() as db, pytest.raises(IntegrityError):
        db.execute(text("UPDATE messages SET body = 'readable' WHERE ciphertext IS NOT NULL"))
        db.commit()
    # And half an encrypted text (a ciphertext with no IV) is refused too.
    with SessionLocal() as db, pytest.raises(IntegrityError):
        db.execute(text("UPDATE messages SET iv = NULL WHERE ciphertext IS NOT NULL"))
        db.commit()


def test_oversized_ciphertext_is_refused(client, pair):
    # The largest allowed: 4,000 characters of text, 3 bytes each, plus the tag.
    biggest = _enc(pair["ana_key"], pair["ben_key"], size=12_016)
    assert len(biggest["ciphertext"]) == MAX_CIPHERTEXT_CHARS
    assert _send(client, pair["ana"], pair["chat"], enc=biggest).status_code == 201

    too_big = _enc(pair["ana_key"], pair["ben_key"], size=12_019)
    assert _send(client, pair["ana"], pair["chat"], enc=too_big).status_code == 422
    # Shorter than any real one (1 byte of text and the 16-byte tag, 24 characters) is refused too.
    too_small = _enc(pair["ana_key"], pair["ben_key"], size=15)
    assert _send(client, pair["ana"], pair["chat"], enc=too_small).status_code == 422


@pytest.mark.parametrize(
    "change",
    [
        {"iv": _b64(os.urandom(16))},  # an IV is exactly 12 bytes
        {"ciphertext": "not base64 at all!"},
        {"body": "and the words too"},  # plain and encrypted at once
    ],
)
def test_a_badly_shaped_encrypted_text_is_refused(client, pair, change):
    enc = _enc(pair["ana_key"], pair["ben_key"])
    text_in = {"enc": enc}
    if "body" in change:
        text_in["body"] = change["body"]
    else:
        enc.update(change)
    assert _send(client, pair["ana"], pair["chat"], **text_in).status_code == 422


def test_a_text_with_neither_body_nor_enc_is_refused(client, pair):
    assert _send(client, pair["ana"], pair["chat"]).status_code == 422


def test_once_both_have_keys_plain_text_is_refused(client, pair):
    refused = _send(client, pair["ana"], pair["chat"], body="hello")
    assert refused.status_code == 409
    assert refused.json()["detail"] == keys.ENCRYPTION_REQUIRED


def test_a_partner_without_a_key_gets_plain_text(client, sign_up):
    ana, ben = sign_up("Ana"), sign_up("Ben")
    chat_id = _start_chat(client, ana, "ben@example.com")
    ana_key = _new_key(client, ana)
    # Ben hasn't logged in since T41: plain goes, and encrypted can't name a key of his.
    assert _send(client, ana, chat_id, body="hello").status_code == 201
    stale = _send(client, ana, chat_id, enc=_enc(ana_key, str(uuid.uuid4())))
    assert stale.status_code == 409
    assert stale.json()["detail"] == keys.PARTNER_KEY_CHANGED


def test_a_text_locked_with_an_old_key_is_refused(client, pair):
    # Ben logs in again: a message still locked with his old key is refused, so
    # the app fetches the new one and locks it again.
    _new_key(client, pair["ben"])
    old_partner_key = _send(client, pair["ana"], pair["chat"], enc=_enc(pair["ana_key"], pair["ben_key"]))
    assert old_partner_key.status_code == 409
    assert old_partner_key.json()["detail"] == keys.PARTNER_KEY_CHANGED

    # Ana logs in somewhere else: this browser's key isn't hers any more.
    ben_now = client.get(f"/api/keys/{_my_id(client, pair['ben'])}", headers=pair["ana"]).json()["key"]["id"]
    _new_key(client, pair["ana"])
    replaced = _send(client, pair["ana"], pair["chat"], enc=_enc(pair["ana_key"], ben_now))
    assert replaced.status_code == 409
    assert replaced.json()["detail"] == keys.KEY_REPLACED


def test_groups_are_never_encrypted(client, pair):
    group = client.post(
        "/api/chats/groups", json={"name": "Trip", "emails": ["ben@example.com"], "user_ids": []}, headers=pair["ana"]
    ).json()["id"]
    refused = _send(client, pair["ana"], group, enc=_enc(pair["ana_key"], pair["ben_key"]))
    assert refused.status_code == 400
    assert _send(client, pair["ana"], group, body="plain in a group").status_code == 201


def test_a_stranger_learns_nothing_from_the_encryption_rules(client, pair, sign_up):
    """The membership check comes first: the same 404 as before T41."""
    dev = sign_up("Dev")
    assert _send(client, dev, pair["chat"], body="hi").status_code == 404


def test_an_edit_is_encrypted_again(client, pair):
    first = _enc(pair["ana_key"], pair["ben_key"])
    _send(client, pair["ana"], pair["chat"], enc=first)
    second = _enc(pair["ana_key"], pair["ben_key"])
    edited = client.patch(f"/api/chats/{pair['chat']}/messages/1", json={"enc": second}, headers=pair["ana"])
    assert edited.status_code == 200
    assert edited.json()["enc"] == second and edited.json()["edited"]
    row = _row(pair["chat"], 1)
    assert row.body == "" and row.ciphertext == second["ciphertext"]

    # A plain edit would put readable words back: refused.
    plain = client.patch(f"/api/chats/{pair['chat']}/messages/1", json={"body": "oops"}, headers=pair["ana"])
    assert plain.status_code == 409
    assert _row(pair["chat"], 1).body == ""


def test_a_delete_erases_the_ciphertext(client, pair):
    _send(client, pair["ana"], pair["chat"], enc=_enc(pair["ana_key"], pair["ben_key"]))
    deleted = client.delete(f"/api/chats/{pair['chat']}/messages/1", headers=pair["ana"])
    assert deleted.status_code == 200
    assert deleted.json()["enc"] is None and deleted.json()["deleted"]
    row = _row(pair["chat"], 1)
    assert (row.body, row.ciphertext, row.iv, row.sender_key_id, row.recipient_key_id) == ("", None, None, None, None)


def test_a_retried_encrypted_send_is_saved_once(client, pair):
    message = {"client_msg_id": str(uuid.uuid4()), "enc": _enc(pair["ana_key"], pair["ben_key"])}
    url = f"/api/chats/{pair['chat']}/messages"
    assert client.post(url, json=message, headers=pair["ana"]).status_code == 201
    again = client.post(url, json=message, headers=pair["ana"])
    assert again.status_code == 200
    assert again.json()["seq"] == 1
