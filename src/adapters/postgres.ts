/**
 * Postgres (Neon) through node-postgres: the mail outbox (migrations/0001_email_outbox.sql), the
 * member registry for card payments (migrations/0002_member_registry.sql) and the copy of the
 * clubhouse's fault reports (migrations/0003_fault_report.sql).
 *
 * The outbox's `claim` is one statement: the inner select takes due rows FOR UPDATE SKIP LOCKED, so
 * two drains running at once never take the same row, and the update leases them before the
 * statement ends. No lock is held while the provider is being called.
 */
import type { QueryResult, QueryResultRow } from "pg";

import type { FeeLine, GymAccess, FaultReport, FaultReports, Household, MailOutbox, MemberRegistry, OutboxEntry, Person, QueuedMail } from "../ports.ts";

/**
 * The connection string with an `sslmode` of prefer, require or verify-ca (Neon gives require)
 * written as verify-full. node-postgres 8 already treats those three as verify-full, so the TLS
 * checks stay the same; written out, they no longer print pg's warning that version 9 will weaken
 * them to libpq's meaning. A URL with `uselibpqcompat=true` has chosen libpq's meaning, and is left
 * as it is.
 */
export const verifyFull = (url: string): string =>
  /[?&]uselibpqcompat=true(?=&|$)/.test(url) ? url : url.replace(/([?&]sslmode=)(?:prefer|require|verify-ca)(?=&|$)/, "$1verify-full");

/** What the adapter needs from node-postgres: a Pool, a Client, or a client inside a transaction. */
export type Queryable = { query<R extends QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>> };

type Claimed = { id: string; to: string; template: string; payload: unknown; attempts: number };

export function postgresOutbox(db: Queryable): MailOutbox {
  return {
    async enqueue({ id, to, template, payload }: QueuedMail) {
      // Stringified here: node-postgres would send a JavaScript array as a Postgres array, not as JSON.
      // Due from 'epoch', not from the column's default now(): the drain asks "due by now?" with the
      // Worker's clock, and one a few milliseconds behind the database's would leave a new message
      // for the next hourly drain instead of the send right after the answer.
      await db.query(`insert into email_outbox (id, "to", template, payload, next_attempt_at) values ($1, $2, $3, $4, 'epoch')`, [id, to, template, JSON.stringify(payload)]);
    },

    async claim(now, limit, leaseUntil) {
      const { rows } = await db.query<Claimed>(
        `update email_outbox set status = 'sending', attempts = attempts + 1, next_attempt_at = $3
         where id in (
           select id from email_outbox
           where status in ('pending', 'sending') and next_attempt_at <= $1
           order by next_attempt_at, created_at
           limit $2
           for update skip locked
         )
         returning id, "to", template, payload, attempts`,
        [now, limit, leaseUntil],
      );
      return rows;
    },

    async sent(id, at) {
      await db.query(`update email_outbox set status = 'sent', sent_at = $2, last_error = null where id = $1 and status = 'sending'`, [id, at]);
    },

    async retry(id, at, error, counted) {
      await db.query(
        `update email_outbox set status = 'pending', next_attempt_at = $2, last_error = $3, attempts = attempts - $4 where id = $1 and status = 'sending'`,
        [id, at, error, counted ? 0 : 1],
      );
    },

    async failed(id, error) {
      await db.query(`update email_outbox set status = 'failed', last_error = $2 where id = $1 and status = 'sending'`, [id, error]);
    },

    async usedSince(since) {
      const { rows } = await db.query<{ n: number }>(`select count(*)::int as n from email_outbox where (status = 'sent' and sent_at >= $1) or status = 'sending'`, [since]);
      return rows[0]?.n ?? 0;
    },

    async purge(before) {
      const result = await db.query(`delete from email_outbox where (status = 'sent' and sent_at < $1) or (status = 'failed' and created_at < $1)`, [before]);
      return result.rowCount ?? 0;
    },
  };
}

// ---------- Transactions ----------

/** A Queryable that can also run work in one transaction, on one connection. */
export type Database = Queryable & { transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> };

async function inTransaction<T>(db: Queryable, work: (tx: Queryable) => Promise<T>): Promise<T> {
  await db.query("begin");
  try {
    const result = await work(db);
    await db.query("commit");
    return result;
  } catch (error) {
    await db.query("rollback").catch(() => undefined);
    throw error;
  }
}

/** One connection (a Client, or the Worker's per-invocation connection): begin and commit on it. */
export const oneConnection = (db: Queryable): Database => ({
  query: <R extends QueryResultRow>(text: string, values?: unknown[]) => db.query<R>(text, values),
  transaction: (work) => inTransaction(db, work),
});

/** A pool: each transaction takes a connection of its own, and gives it back. */
export const pooled = (pool: Queryable & { connect(): Promise<Queryable & { release(): void }> }): Database => ({
  query: <R extends QueryResultRow>(text: string, values?: unknown[]) => pool.query<R>(text, values),
  async transaction(work) {
    const client = await pool.connect();
    try {
      return await inTransaction(client, work);
    } finally {
      client.release();
    }
  },
});

// ---------- The member registry ----------

type Row = Record<string, unknown>;
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

function personOf(row: Row): Person {
  const gym: GymAccess | null =
    row["gym_status"] === null
      ? null
      : {
          priceKr: Number(row["gym_price_kr"]),
          status: row["gym_status"] === "granted" ? "granted" : "pending",
          expiresOn: String(row["gym_expires_on"]),
        };
  return {
    id: String(row["id"]),
    primary: row["is_primary"] === true,
    firstName: String(row["first_name"]),
    lastName: String(row["last_name"]),
    birthYear: Number(row["birth_year"]),
    email: text(row["email"]),
    phone: text(row["phone"]),
    personnummerSealed: String(row["personnummer_sealed"]),
    guardianName: text(row["guardian_name"]),
    guardianContact: text(row["guardian_contact"]),
    tavlingslicens: row["tavlingslicens"] === true,
    paddlingGroups: row["paddling_groups"] as string[],
    gym,
    doorKeyId: text(row["door_key_id"]),
    doorError: text(row["door_error"]),
  };
}

/** The same contract as the SQLite registry (test/registry.test.ts runs both). Several rows change in one transaction. */
export function postgresRegistry(db: Database): MemberRegistry {
  return {
    async createHousehold(h) {
      await db.transaction(async (tx) => {
        await tx.query(
          `insert into household (id, season, plan_code, signup_month, lines, total_kr, paid, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [h.id, h.season, h.planCode, h.signupMonth, JSON.stringify(h.lines), h.totalKr, h.paid, h.createdAt],
        );
        for (const [position, p] of h.people.entries()) {
          await tx.query(
            `insert into person (id, household_id, position, is_primary, first_name, last_name, birth_year, email, phone, personnummer_sealed,
                                 guardian_name, guardian_contact, tavlingslicens, paddling_groups, gym_price_kr, gym_status, gym_expires_on, door_key_id, door_error)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
            [
              p.id, h.id, position, p.primary, p.firstName, p.lastName, p.birthYear, p.email, p.phone, p.personnummerSealed,
              p.guardianName, p.guardianContact, p.tavlingslicens, JSON.stringify(p.paddlingGroups),
              p.gym?.priceKr ?? null, p.gym?.status ?? null, p.gym?.expiresOn ?? null, p.doorKeyId, p.doorError,
            ],
          );
        }
      });
    },

    async household(id): Promise<Household | null> {
      const { rows } = await db.query<Row>(`select * from household where id = $1`, [id]);
      const row = rows[0];
      if (!row) return null;
      const people = await db.query<Row>(`select * from person where household_id = $1 order by position`, [id]);
      return {
        id: String(row["id"]),
        season: Number(row["season"]),
        planCode: String(row["plan_code"]),
        signupMonth: Number(row["signup_month"]),
        lines: row["lines"] as FeeLine[],
        totalKr: Number(row["total_kr"]),
        paid: row["paid"] === true,
        createdAt: row["created_at"] as Date,
        people: people.rows.map(personOf),
      };
    },

    async recordPayment({ householdId, checkoutId, amountKr, at }) {
      return db.transaction(async (tx) => {
        // Locked, so a purge of unpaid households waits and then finds this one paid.
        const found = await tx.query(`select 1 from household where id = $1 for update`, [householdId]);
        if (found.rowCount === 0) return "unknown-household";
        // The primary key decides, inside the transaction: no "check, then insert" to race.
        const inserted = await tx.query(`insert into payment (checkout_id, household_id, amount_kr, paid_at) values ($1, $2, $3, $4) on conflict do nothing`, [checkoutId, householdId, amountKr, at]);
        if (inserted.rowCount === 0) return "replay";
        await tx.query(`update household set paid = true where id = $1`, [householdId]);
        await tx.query(`update person set gym_status = 'granted' where household_id = $1 and gym_status = 'pending'`, [householdId]);
        await tx.query(
          `insert into federation_outbox (id, household_id, person_id, next_attempt_at) select 'fed-' || id, household_id, id, $1 from person where household_id = $2 on conflict do nothing`,
          [at, householdId],
        );
        return "recorded";
      });
    },

    async recordDoor(personId, outcome) {
      if ("keyId" in outcome) await db.query(`update person set door_key_id = $2, door_error = null where id = $1`, [personId, outcome.keyId]);
      else await db.query(`update person set door_error = $2 where id = $1`, [personId, outcome.error]);
    },

    async claimReceipt(householdId) {
      // One statement: of two callers at once, exactly one changes the row.
      const result = await db.query(`update household set receipt_sent = true where id = $1 and not receipt_sent`, [householdId]);
      return result.rowCount === 1;
    },

    async claimFollowUp(householdId, now, until) {
      // One statement: of two callers at once, exactly one takes a hold that is free or has run out.
      const result = await db.query(`update household set follow_up_until = $3 where id = $1 and (follow_up_until is null or follow_up_until < $2)`, [householdId, now, until]);
      return result.rowCount === 1;
    },

    async releaseFollowUp(householdId, until) {
      await db.query(`update household set follow_up_until = null where id = $1 and follow_up_until = $2`, [householdId, until]);
    },

    async outbox(dueBy, limit): Promise<OutboxEntry[]> {
      const { rows } =
        dueBy === null
          ? await db.query<Row>(`select * from federation_outbox where status = 'pending' order by next_attempt_at, id limit $1`, [limit])
          : await db.query<Row>(`select * from federation_outbox where status = 'pending' and next_attempt_at <= $1 order by next_attempt_at, id limit $2`, [dueBy, limit]);
      return rows.map((row) => ({
        id: String(row["id"]),
        householdId: String(row["household_id"]),
        personId: String(row["person_id"]),
        attempts: Number(row["attempts"]),
        nextAttemptAt: row["next_attempt_at"] as Date,
        lastError: text(row["last_error"]),
      }));
    },

    async settleOutbox(entryId, outcome) {
      if (outcome.kind === "retry") {
        await db.query(`update federation_outbox set attempts = attempts + 1, next_attempt_at = $2, last_error = $3 where id = $1 and status = 'pending'`, [entryId, outcome.at, outcome.error]);
      } else if (outcome.kind === "delivered") {
        await db.query(`update federation_outbox set status = 'delivered', ref = $2, via = $3, last_error = null, settled_at = now() where id = $1 and status = 'pending'`, [entryId, outcome.ref, outcome.via]);
      } else {
        await db.query(`update federation_outbox set status = 'failed', last_error = $2, settled_at = now() where id = $1 and status = 'pending'`, [entryId, outcome.error]);
      }
    },

    async purgeUnpaid(olderThan) {
      // People and their federation entries go with the household (on delete cascade).
      const result = await db.query(`delete from household where not paid and created_at < $1`, [olderThan]);
      return result.rowCount ?? 0;
    },
  };
}

// ---------- The clubhouse's fault reports ----------

function faultReportOf(row: Row): FaultReport {
  return {
    id: String(row["id"]),
    reference: String(row["reference"]),
    what: String(row["what"]),
    description: String(row["description"]),
    photoUrls: row["photo_urls"] as string[],
    name: text(row["name"]),
    email: text(row["email"]),
    listed: row["listed"] as boolean,
    createdAt: new Date(row["created_at"] as Date),
  };
}

/** The same contract as memoryFaultReports (test/reports.test.ts runs both). */
export function postgresFaultReports(db: Queryable): FaultReports {
  return {
    async add(r) {
      await db.query(
        "insert into fault_report (id, reference, what, description, photo_urls, name, email, listed, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
        [r.id, r.reference, r.what, r.description, JSON.stringify(r.photoUrls), r.name, r.email, r.listed, r.createdAt],
      );
    },
    async notInSheet(limit) {
      const { rows } = await db.query<Row>("select * from fault_report where in_sheet_at is null order by created_at limit $1", [limit]);
      return rows.map(faultReportOf);
    },
    async inSheet(id, at) {
      await db.query("update fault_report set in_sheet_at = $2 where id = $1", [id, at]);
    },
    async alertOnce(id, at) {
      const { rowCount } = await db.query("update fault_report set alerted_at = $2 where id = $1 and alerted_at is null", [id, at]);
      return rowCount === 1;
    },
    async forgetReporters(before) {
      const { rowCount } = await db.query("update fault_report set name = null, email = null where created_at < $1 and (name is not null or email is not null)", [before]);
      return rowCount ?? 0;
    },
  };
}
