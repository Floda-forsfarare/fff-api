/**
 * Reporting members to the federation (Idrottsarenan), without ever making a signup wait on it.
 *
 * A paid signup puts one entry per person in the outbox, in the same transaction as the payment.
 * `deliver` works the queue: a success settles the entry, a fault on their side schedules a later
 * attempt, and data they refuse is parked for a human. Until the club has API access, the board
 * drains the queue with `exportPending` and reads the file in by hand.
 */
import type { Deps } from "./deps.ts";
import { scrub } from "./log.ts";
import type { FederationMember, Household, OutboxEntry } from "./ports.ts";

const BATCH = 50;
const FIRST_DELAY_MS = 5 * 60_000;
const MAX_DELAY_MS = 24 * 3_600_000;

/** 5 minutes, doubling per attempt, at most a day. */
export const retryDelayMs = (attempts: number): number => Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * 2 ** Math.min(attempts, 20));

function memberOf({ sealer }: Deps, household: Household, entry: OutboxEntry): FederationMember | null {
  const person = household.people.find((p) => p.id === entry.personId);
  if (!person) return null;
  return {
    personnummer: sealer.open(person.personnummerSealed, person.id),
    firstName: person.firstName,
    lastName: person.lastName,
    email: person.email,
    guardianName: person.guardianName,
    guardianContact: person.guardianContact,
    season: household.season,
  };
}

/** Throws when the sealed personnummer will not open (another sealing key, a damaged row). */
async function load(deps: Deps, entry: OutboxEntry): Promise<FederationMember | null> {
  const household = await deps.registry.household(entry.householdId);
  return household ? memberOf(deps, household, entry) : null;
}

const message = (error: unknown): string => scrub(error instanceof Error ? error.message : String(error));

export type Delivery = { readonly delivered: number; readonly retried: number; readonly failed: number };

/** One pass over what is due. Meant to be run on a schedule; safe to run concurrently with signups. */
export async function deliver(deps: Deps): Promise<Delivery> {
  const { registry, federation, alert } = deps;
  const now = deps.now();
  const tally = { delivered: 0, retried: 0, failed: 0 };

  for (const entry of await registry.outbox(now, BATCH)) {
    const later = new Date(now.getTime() + retryDelayMs(entry.attempts));
    let member: FederationMember | null;
    try {
      member = await load(deps, entry);
    } catch (error) {
      // One member that cannot be read must not stop the queue behind it. Kept, not failed: the
      // usual cause is the wrong sealing key, and the entry is good again once the key is.
      await registry.settleOutbox(entry.id, { kind: "retry", at: later, error: message(error) });
      await alert("A member could not be read for the federation", `Outbox entry ${entry.id} (person ${entry.personId}): ${message(error)}`);
      tally.retried++;
      continue;
    }
    if (!member) {
      await registry.settleOutbox(entry.id, { kind: "failed", error: "the person no longer exists" });
      tally.failed++;
      continue;
    }
    // An adapter that throws is treated like one that says "try later": the entry must not be lost.
    const result = await federation.upsertMember(member).catch((error: unknown) => ({ ok: false as const, retry: true, error: message(error) }));
    // The federation's own words may quote the member back: scrubbed before they are stored or sent on.
    const error = result.ok ? "" : scrub(result.error);
    if (result.ok) {
      await registry.settleOutbox(entry.id, { kind: "delivered", ref: result.ref, via: "api" });
      tally.delivered++;
    } else if (result.retry) {
      await registry.settleOutbox(entry.id, { kind: "retry", at: later, error });
      tally.retried++;
    } else {
      await registry.settleOutbox(entry.id, { kind: "failed", error });
      await alert("The federation refused a member", `Outbox entry ${entry.id} (person ${entry.personId}): ${error}`);
      tally.failed++;
    }
  }
  if (tally.delivered + tally.retried + tally.failed > 0) deps.log(tally.failed > 0 ? "error" : "info", "federation.delivery", tally);
  return tally;
}

const cell = (value: string | null): string => {
  // A leading =, +, - or @ would run as a formula when the board opens the file in a spreadsheet.
  const text = (value ?? "").replace(/^[=+\-@\t\r]/, "'$&");
  return /[",;\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

/**
 * Everything not yet reported, as CSV, and marked as delivered by export.
 *
 * The file contains personnummer in the clear. Whoever calls this must be an authenticated board
 * member, and the result goes to them and nowhere else: not a log, not an email. The column
 * layout is ours; Idrottsarenan's import format has not been checked against this yet.
 */
export async function exportPending(deps: Deps): Promise<{ readonly csv: string; readonly count: number; readonly unreadable: number }> {
  const { registry } = deps;
  const rows = ["personnummer;fornamn;efternamn;epost;malsman;malsman_kontakt;sasong"];
  const exported: string[] = [];
  let unreadable = 0;

  for (const entry of await registry.outbox(null, 10_000)) {
    // A member that cannot be read stays in the queue and is counted; the rest are still exported.
    const m = await load(deps, entry).catch(() => (unreadable++, null));
    if (!m) continue;
    rows.push([m.personnummer, m.firstName, m.lastName, m.email, m.guardianName, m.guardianContact, String(m.season)].map(cell).join(";"));
    exported.push(entry.id);
  }
  // Settled only once the whole file exists: a failure half way exports nothing rather than half.
  for (const id of exported) await registry.settleOutbox(id, { kind: "delivered", ref: "export", via: "export" });
  // The count only: the export is the one place personnummer leaves in the clear, so that it happened is worth a record.
  deps.log(unreadable > 0 ? "error" : "info", "federation.exported", { count: exported.length, unreadable });
  return { csv: `${rows.join("\n")}\n`, count: exported.length, unreadable };
}
