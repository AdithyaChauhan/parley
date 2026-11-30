import base64
import binascii
import uuid
from datetime import datetime

from pydantic import BaseModel, ConfigDict, field_validator

# A raw P-256 public key: 0x04, then the point's x and y (32 bytes each).
PUBLIC_KEY_BYTES = 65


class NewKeyRequest(BaseModel):
    """My new public key, made by the browser at log-in (D43)."""

    public_key: str

    @field_validator("public_key")
    @classmethod
    def raw_p256_point(cls, value: str) -> str:
        # The server never uses the key. It only checks the shape, so a broken
        # app can't hand partners something that's plainly not a key.
        try:
            raw = base64.b64decode(value, validate=True)
        except binascii.Error:
            raise ValueError("Not base64")
        if len(raw) != PUBLIC_KEY_BYTES or raw[0] != 0x04:
            raise ValueError("Not a raw P-256 public key")
        return value


class KeyOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    user_id: uuid.UUID
    public_key: str
    created_at: datetime


class CurrentKeyOut(BaseModel):
    # Null: they haven't logged in since T41, so messages to them go plain (D43).
    key: KeyOut | None
