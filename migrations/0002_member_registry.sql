-- The member registry for card payments (src/adapters/postgres.ts, postgresRegistry): the same four
-- tables as the SQLite registry (src/adapters/sqlite.ts), in Postgres types. A household is written
-- unpaid at signup; the payment webhook marks it paid, grants the gym access, and queues everyone
-- for the federation. Unused while payment is by hand.
create table household (
  id               text primary key,
  season           integer not null,
  plan_code        text not null,
  signup_month     integer not null check (signup_month between 1 and 12),
  lines            jsonb not null,
  total_kr         integer not null check (total_kr >= 0),
  paid             boolean not null default false,
  receipt_sent     boolean not null default false,
  -- Held by the webhook delivery doing the door and receipt step, so a second delivery at the same
  -- time (another Worker isolate) waits its turn instead of making a second key.
  follow_up_until  timestamptz,
  created_at       timestamptz not null
);

create table person (
  id                   text primary key,
  household_id         text not null references household (id) on delete cascade,
  position             integer not null,
  is_primary           boolean not null,
  first_name           text not null,
  last_name            text not null,
  birth_year           integer not null,
  email                text,
  phone                text,
  personnummer_sealed  text not null,
  guardian_name        text,
  guardian_contact     text,
  tavlingslicens       boolean not null,
  paddling_groups      jsonb not null,
  gym_price_kr         integer,
  gym_status           text check (gym_status in ('pending', 'granted')),
  -- YYYY-MM-DD as text, never a date: node-postgres reads a date at local midnight, which can be the
  -- day before, and this day decides when a door key stops working.
  gym_expires_on       text check (gym_expires_on ~ '^\d{4}-\d{2}-\d{2}$'),
  door_key_id          text,
  door_error           text
);
create index person_household on person (household_id, position);

-- The primary key is the idempotency of the payment webhook: one checkout, one payment.
create table payment (
  checkout_id   text primary key,
  household_id  text not null references household (id),
  amount_kr     integer not null,
  paid_at       timestamptz not null
);

-- Members to report to the federation (src/outbox.ts). Named apart from email_outbox.
create table federation_outbox (
  id               text primary key,
  household_id     text not null references household (id) on delete cascade,
  person_id        text not null references person (id) on delete cascade,
  status           text not null default 'pending' check (status in ('pending', 'delivered', 'failed')),
  attempts         integer not null default 0,
  next_attempt_at  timestamptz not null,
  last_error       text,
  ref              text,
  via              text check (via in ('api', 'export')),
  settled_at       timestamptz
);
create index federation_outbox_due on federation_outbox (status, next_attempt_at);
