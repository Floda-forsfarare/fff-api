-- Transactional mail. A use case writes a row here instead of sending (in the same transaction as
-- the event, wherever that event is in this database); the scheduled drain in src/mail.ts sends it.
-- The id is also the provider's idempotency key, so a message sent twice is delivered once.
create table email_outbox (
  id               uuid primary key default gen_random_uuid(),
  "to"             text not null,
  template         text not null,
  payload          jsonb not null,
  status           text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed')),
  attempts         integer not null default 0 check (attempts >= 0),
  last_error       text,
  created_at       timestamptz not null default now(),
  sent_at          timestamptz,
  next_attempt_at  timestamptz not null default now()
);

-- What the drain looks for: messages not yet settled, by when they are due.
create index email_outbox_due on email_outbox (next_attempt_at) where status in ('pending', 'sending');

-- What the daily quota counts: messages sent since midnight UTC.
create index email_outbox_sent on email_outbox (sent_at) where status = 'sent';
