ALTER TABLE credit_card_purchases ADD COLUMN purchased_on DATE;

CREATE TABLE bank_notification_suggestions (
    id UUID NOT NULL DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    scope_id UUID NOT NULL,
    event_id UUID NOT NULL,
    bank_reference CHAR(64),
    status VARCHAR(12) NOT NULL CHECK (status IN ('PENDING', 'BLOCKED', 'CONFIRMED', 'IGNORED')),
    movement JSONB NOT NULL,
    action JSONB NOT NULL,
    entity_id UUID,
    created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT bank_notification_suggestions_pkey PRIMARY KEY (id),
    CONSTRAINT bank_notification_suggestions_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX bank_notification_suggestions_user_id_event_id_key
    ON bank_notification_suggestions(user_id, event_id);
CREATE UNIQUE INDEX bank_notification_suggestions_user_id_bank_reference_key
    ON bank_notification_suggestions(user_id, bank_reference);
CREATE INDEX bank_notif_suggestions_scope_status_expires_idx
    ON bank_notification_suggestions(user_id, scope_id, status, expires_at);
