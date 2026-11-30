import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Index, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base


class UserKey(Base):
    """One login's public key for end-to-end encryption (D43).

    Each login makes a new key pair in the browser. Only the public half comes
    here; the private half never leaves that browser. A person's newest row is
    their current key. Older rows stay, because a message names the two keys it
    was locked with, and the partner still needs the old public key to read it.
    """

    __tablename__ = "user_keys"
    __table_args__ = (
        # "This person's newest key": the question every send and fetch asks.
        Index("user_keys_user_created", "user_id", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    # Base64 of the raw P-256 public key (65 bytes). Public on purpose: it's
    # only given to people who share a direct chat with its owner.
    public_key: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
