"""call notes: messages may be a "call" note (T40)

Expand only (D31): one more allowed kind. The old code never writes it, and
a rolling deploy's old copy shows a call note as an empty message for a moment.

Revision ID: e5a1c7f3b9d2
Revises: d2f6b8a1c3e5
Create Date: 2026-11-28 18:00:00

"""
from typing import Sequence, Union

from alembic import op


# revision identifiers, used by Alembic.
revision: str = 'e5a1c7f3b9d2'
down_revision: Union[str, Sequence[str], None] = 'd2f6b8a1c3e5'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.drop_constraint('messages_kind_valid', 'messages', type_='check')
    op.create_check_constraint(
        'messages_kind_valid', 'messages', "kind IN ('text', 'system', 'file', 'reaction', 'edit', 'delete', 'call')"
    )


def downgrade() -> None:
    op.execute("DELETE FROM messages WHERE kind = 'call'")
    op.drop_constraint('messages_kind_valid', 'messages', type_='check')
    op.create_check_constraint(
        'messages_kind_valid', 'messages', "kind IN ('text', 'system', 'file', 'reaction', 'edit', 'delete')"
    )
