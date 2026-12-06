/**
 * The member registry in SQLite, through Node's built-in node:sqlite. One file on disk is the
 * whole registry, so backing it up is copying a file (use SQLite's own backup, not `cp`, while
 * the service runs).
 *
 * Every method that changes more than one row does so in one transaction. Timestamps are ISO 8601
 * in UTC, which sort as text. The schema uses nothing Postgres lacks, should the registry move.
 */
import { DatabaseSync } from "node:sqlite";

import type { FeeLine, GymAccess, Household, MemberRegistry, OutboxEntry, Person } from "../ports.ts";

const SCHEMA = `
create table if not exists household (
  id            text primary key,
  season        integer not null,
  plan_code     text not null,
  signup_month  integer not null check (signup_month between 1 and 12),
  lines         text not null,
  total_kr      integer not null check (total_kr >= 0),
  paid          integer not null default 0 check (paid in (0, 1)),
  receipt_sent  integer not null default 0 check (receipt_sent in (0, 1)),
  created_at    text not null,
  follow_up_until text
) strict;

create table if not exists person (
  id                   text primary key,
  household_id         text not null references household (id) on delete cascade,
  position             integer not null,
  is_primary           integer not null check (is_primary in (0, 1)),
  first_name           text not null,
  last_name            text not null,
  birth_year           integer not null,
  email                text,
  phone                text,
  personnummer_sealed  text not null,
  guardian_name        text,
  guardian_contact     text,
  tavlingslicens       integer not null check (tavlingslicens in (0, 1)),
  paddling_groups      text not null,
  gym_price_kr         integer,
  gym_status           text check (gym_status in ('pending', 'granted')),
  gym_expires_on       text,
  door_key_id          text,
  door_error           text
) strict;
create index if not exists person_household on person (household_id, position);

-- The primary key is the idempotency of the payment webhook: one checkout, one payment.
create table if not exists payment (
  checkout_id   text primary key,
  household_id  text not null references household (id),
  amount_kr     integer not null,
  paid_at       text not null
) strict;

create table if not exists outbox (
  id               text primary key,
  household_id     text not null references household (id) on delete cascade,
  person_id        text not null references person (id) on delete cascade,
  status           text not null default 'pending' check (status in ('pending', 'delivered', 'failed')),
  attempts         integer not null default 0,
  next_attempt_at  text not null,
  last_error       text,
  ref              text,
  via              text check (via in ('api', 'export')),
  settled_at       text
) strict;
create index if not exists outbox_due on outbox (status, next_attempt_at);
`;

type Row = Record<string, unknown>;
const str = (value: unknown): string => String(value);
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const int = (value: unknown): number => Number(value);

function personOf(row: Row): Person {
  const gym: GymAccess | null =
    row["gym_status"] === null
      ? null
      : {
          priceKr: int(row["gym_price_kr"]),
          status: row["gym_status"] === "granted" ? "granted" : "pending",
          expiresOn: str(row["gym_expires_on"]),
        };
  return {
    id: str(row["id"]),
    primary: row["is_primary"] === 1,
    firstName: str(row["first_name"]),
    lastName: str(row["last_name"]),
    birthYear: int(row["birth_year"]),
    email: text(row["email"]),
    phone: text(row["phone"]),
    personnummerSealed: str(row["personnummer_sealed"]),
    guardianName: text(row["guardian_name"]),
    guardianContact: text(row["guardian_contact"]),
    tavlingslicens: row["tavlingslicens"] === 1,
    paddlingGroups: JSON.parse(str(row["paddling_groups"])) as string[],
    gym,
    doorKeyId: text(row["door_key_id"]),
    doorError: text(row["door_error"]),
  };
}

/** `path` is a file, or ":memory:" for a registry that lives as long as the process. */
export function sqliteRegistry(path: string): MemberRegistry & { close(): void } {
  const db = new DatabaseSync(path);
  // Foreign keys are off by default in SQLite. WAL lets a reader (a backup) run beside a writer.
  db.exec("pragma foreign_keys = on; pragma journal_mode = wal; pragma busy_timeout = 5000;");
  db.exec(SCHEMA);
  // A file made before the column existed gets it now; on a new file the column is already there.
  if (!(db.prepare("select name from pragma_table_info('household') where name = 'follow_up_until'").get())) db.exec("alter table household add column follow_up_until text");

  /** `immediate` takes the write lock at once, so two writers queue instead of one failing midway. */
  function transaction<T>(work: () => T): T {
    db.exec("begin immediate");
    try {
      const result = work();
      db.exec("commit");
      return result;
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }

  const now = (): string => new Date().toISOString();

  return {
    close: () => db.close(),

    async createHousehold(h) {
      transaction(() => {
        db.prepare("insert into household (id, season, plan_code, signup_month, lines, total_kr, paid, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)").run(
          h.id, h.season, h.planCode, h.signupMonth, JSON.stringify(h.lines), h.totalKr, h.paid ? 1 : 0, h.createdAt.toISOString(),
        );
        const insert = db.prepare(
          `insert into person (id, household_id, position, is_primary, first_name, last_name, birth_year, email, phone, personnummer_sealed,
                               guardian_name, guardian_contact, tavlingslicens, paddling_groups, gym_price_kr, gym_status, gym_expires_on, door_key_id, door_error)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        h.people.forEach((p, position) => {
          insert.run(
            p.id, h.id, position, p.primary ? 1 : 0, p.firstName, p.lastName, p.birthYear, p.email, p.phone, p.personnummerSealed,
            p.guardianName, p.guardianContact, p.tavlingslicens ? 1 : 0, JSON.stringify(p.paddlingGroups),
            p.gym?.priceKr ?? null, p.gym?.status ?? null, p.gym?.expiresOn ?? null, p.doorKeyId, p.doorError,
          );
        });
      });
    },

    async household(id): Promise<Household | null> {
      const row = db.prepare("select * from household where id = ?").get(id) as Row | undefined;
      if (!row) return null;
      const people = db.prepare("select * from person where household_id = ? order by position").all(id) as Row[];
      return {
        id: str(row["id"]),
        season: int(row["season"]),
        planCode: str(row["plan_code"]),
        signupMonth: int(row["signup_month"]),
        lines: JSON.parse(str(row["lines"])) as FeeLine[],
        totalKr: int(row["total_kr"]),
        paid: row["paid"] === 1,
        createdAt: new Date(str(row["created_at"])),
        people: people.map(personOf),
      };
    },

    async recordPayment({ householdId, checkoutId, amountKr, at }) {
      return transaction(() => {
        if (!db.prepare("select 1 from household where id = ?").get(householdId)) return "unknown-household";
        // The primary key decides, inside the transaction: no "check, then insert" to race.
        const inserted = db.prepare("insert into payment (checkout_id, household_id, amount_kr, paid_at) values (?, ?, ?, ?) on conflict do nothing").run(checkoutId, householdId, amountKr, at.toISOString());
        if (inserted.changes === 0) return "replay";
        db.prepare("update household set paid = 1 where id = ?").run(householdId);
        db.prepare("update person set gym_status = 'granted' where household_id = ? and gym_status = 'pending'").run(householdId);
        db.prepare("insert into outbox (id, household_id, person_id, next_attempt_at) select 'fed-' || id, household_id, id, ? from person where household_id = ? on conflict do nothing").run(at.toISOString(), householdId);
        return "recorded";
      });
    },

    async recordDoor(personId, outcome) {
      if ("keyId" in outcome) db.prepare("update person set door_key_id = ?, door_error = null where id = ?").run(outcome.keyId, personId);
      else db.prepare("update person set door_error = ? where id = ?").run(outcome.error, personId);
    },

    async claimReceipt(householdId) {
      // One statement: of two callers at once, exactly one changes the row.
      return db.prepare("update household set receipt_sent = 1 where id = ? and receipt_sent = 0").run(householdId).changes === 1;
    },

    async claimFollowUp(householdId, now, until) {
      // One statement: of two callers at once, exactly one takes a hold that is free or has run out.
      return db.prepare("update household set follow_up_until = ? where id = ? and (follow_up_until is null or follow_up_until < ?)").run(until.toISOString(), householdId, now.toISOString()).changes === 1;
    },

    async releaseFollowUp(householdId, until) {
      db.prepare("update household set follow_up_until = null where id = ? and follow_up_until = ?").run(householdId, until.toISOString());
    },

    async outbox(dueBy, limit): Promise<OutboxEntry[]> {
      const rows = (
        dueBy === null
          ? db.prepare("select * from outbox where status = 'pending' order by next_attempt_at, id limit ?").all(limit)
          : db.prepare("select * from outbox where status = 'pending' and next_attempt_at <= ? order by next_attempt_at, id limit ?").all(dueBy.toISOString(), limit)
      ) as Row[];
      return rows.map((row) => ({
        id: str(row["id"]),
        householdId: str(row["household_id"]),
        personId: str(row["person_id"]),
        attempts: int(row["attempts"]),
        nextAttemptAt: new Date(str(row["next_attempt_at"])),
        lastError: text(row["last_error"]),
      }));
    },

    async settleOutbox(entryId, outcome) {
      if (outcome.kind === "retry") {
        db.prepare("update outbox set attempts = attempts + 1, next_attempt_at = ?, last_error = ? where id = ? and status = 'pending'").run(outcome.at.toISOString(), outcome.error, entryId);
      } else if (outcome.kind === "delivered") {
        db.prepare("update outbox set status = 'delivered', ref = ?, via = ?, last_error = null, settled_at = ? where id = ? and status = 'pending'").run(outcome.ref, outcome.via, now(), entryId);
      } else {
        db.prepare("update outbox set status = 'failed', last_error = ?, settled_at = ? where id = ? and status = 'pending'").run(outcome.error, now(), entryId);
      }
    },

    async purgeUnpaid(olderThan) {
      // People and their outbox entries go with the household (on delete cascade).
      return Number(db.prepare("delete from household where paid = 0 and created_at < ?").run(olderThan.toISOString()).changes);
    },
  };
}
