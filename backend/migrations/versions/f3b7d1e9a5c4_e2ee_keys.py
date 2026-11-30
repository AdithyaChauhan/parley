"""e2ee: public keys, and encrypted texts in messages (T41)

Expand only (D31): a new table and four empty columns. The old code never
writes them, and a rolling deploy's old copy shows an encrypted text as an
empty bubble for a moment.

Revision ID: f3b7d1e9a5c4
Revises: e5a1c7f3b9d2
Create Date: 2026-11-28 21:00:00

"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op


# revision identifiers, used by Alembic.
revision: str = 'f3b7d1e9a5c4'
down_revision: Union[str, Sequence[str], None] = 'e5a1c7f3b9d2'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

# Plain (none of the four) or encrypted (all four, and no readable text).
ENCRYPTED_VALID = (
    "(ciphertext IS NULL AND iv IS NULL AND sender_key_id IS NULL AND recipient_key_id IS NULL)"
    " OR (ciphertext IS NOT NULL AND iv IS NOT NULL AND sender_key_id IS NOT NULL"
    " AND recipient_key_id IS NOT NULL AND body = '')"
)


def upgrade() -> None:
    op.create_table(
        'user_keys',
        sa.Column('id', sa.Uuid(), nullable=False),
        sa.Column('user_id', sa.Uuid(), nullable=False),
        sa.Column('public_key', sa.Text(), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.ForeignKeyConstraint(['user_id'], ['users.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id'),
    )
    op.create_index('user_keys_user_created', 'user_keys', ['user_id', 'created_at'])
    op.add_column('messages', sa.Column('ciphertext', sa.Text(), nullable=True))
    op.add_column('messages', sa.Column('iv', sa.Text(), nullable=True))
    op.add_column('messages', sa.Column('sender_key_id', sa.Uuid(), nullable=True))
    op.add_column('messages', sa.Column('recipient_key_id', sa.Uuid(), nullable=True))
    op.create_foreign_key('messages_sender_key_id_fkey', 'messages', 'user_keys', ['sender_key_id'], ['id'])
    op.create_foreign_key('messages_recipient_key_id_fkey', 'messages', 'user_keys', ['recipient_key_id'], ['id'])
    op.create_check_constraint('messages_encrypted_valid', 'messages', ENCRYPTED_VALID)


def downgrade() -> None:
    # Encrypted texts can't become plain again: they're left with an empty body.
    op.drop_constraint('messages_encrypted_valid', 'messages', type_='check')
    op.drop_constraint('messages_recipient_key_id_fkey', 'messages', type_='foreignkey')
    op.drop_constraint('messages_sender_key_id_fkey', 'messages', type_='foreignkey')
    op.drop_column('messages', 'recipient_key_id')
    op.drop_column('messages', 'sender_key_id')
    op.drop_column('messages', 'iv')
    op.drop_column('messages', 'ciphertext')
    op.drop_index('user_keys_user_created', table_name='user_keys')
    op.drop_table('user_keys')
