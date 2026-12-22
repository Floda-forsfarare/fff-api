/**
 * Every port, in memory. For tests and local runs: nothing here survives a restart, and nothing
 * here should be wired into a deployment (the Worker counts signups with Cloudflare's rate limiting).
 */
import type {
  Captcha,
  CheckoutSession,
  CheckoutRequest,
  DoorAccess,
  FederationMember,
  FederationRegistry,
  FederationResult,
  GrantResult,
  FaultReport,
  FaultReportRow,
  FaultReports,
  ReportSheet,
  Household,
  IntakeSignup,
  Logger,
  Mail,
  MailOutbox,
  Mailer,
  MemberRegistry,
  OutboxEntry,
  OutboxOutcome,
  PaidEvent,
  Payments,
  Photo,
  PhotoStore,
  QueuedMail,
  RateLimiter,
  SignupIntake,
} from "../ports.ts";
import { InvalidSignature } from "../ports.ts";
import { line, record } from "../log.ts";

export function memoryRegistry(): MemberRegistry & { readonly settled: Map<string, OutboxOutcome> } {
  const households = new Map<string, Household>();
  const payments = new Set<string>();
  const receipts = new Set<string>();
  const holds = new Map<string, Date>();
  const queue = new Map<string, OutboxEntry>();
  const settled = new Map<string, OutboxOutcome>();

  return {
    settled,
    createHousehold: async (household) => void households.set(household.id, household),
    household: async (id) => households.get(id) ?? null,

    async recordPayment({ householdId, checkoutId, at }) {
      const household = households.get(householdId);
      if (!household) return "unknown-household";
      if (payments.has(checkoutId)) return "replay";
      payments.add(checkoutId);
      households.set(householdId, {
        ...household,
        paid: true,
        people: household.people.map((p) => (p.gym ? { ...p, gym: { ...p.gym, status: "granted" as const } } : p)),
      });
      for (const person of household.people) {
        const id = `outbox-${person.id}`;
        queue.set(id, { id, householdId, personId: person.id, attempts: 0, nextAttemptAt: at, lastError: null });
      }
      return "recorded";
    },

    async recordDoor(personId, outcome) {
      for (const [id, household] of households) {
        households.set(id, {
          ...household,
          people: household.people.map((p) =>
            p.id === personId ? { ...p, ...("keyId" in outcome ? { doorKeyId: outcome.keyId, doorError: null } : { doorError: outcome.error }) } : p,
          ),
        });
      }
    },

    async claimReceipt(householdId) {
      if (receipts.has(householdId)) return false;
      receipts.add(householdId);
      return true;
    },

    async claimFollowUp(householdId, now, until) {
      const held = holds.get(householdId);
      if (held && held >= now) return false;
      holds.set(householdId, until);
      return true;
    },
    async releaseFollowUp(householdId, until) {
      if (holds.get(householdId)?.getTime() === until.getTime()) holds.delete(householdId);
    },

    outbox: async (dueBy, limit) => [...queue.values()].filter((entry) => dueBy === null || entry.nextAttemptAt <= dueBy).slice(0, limit),

    async settleOutbox(entryId, outcome) {
      const entry = queue.get(entryId);
      if (!entry) return;
      settled.set(entryId, outcome);
      if (outcome.kind === "retry") queue.set(entryId, { ...entry, attempts: entry.attempts + 1, nextAttemptAt: outcome.at, lastError: outcome.error });
      else queue.delete(entryId);
    },

    async purgeUnpaid(olderThan) {
      const stale = [...households.values()].filter((h) => !h.paid && h.createdAt < olderThan);
      for (const household of stale) households.delete(household.id);
      return stale.length;
    },
  };
}

/** Checkouts that go nowhere. A "webhook" body is the PaidEvent as JSON, signed with the word "signed". */
export function memoryPayments(options: { readonly live?: boolean; readonly fail?: boolean } = {}): Payments & { readonly checkouts: CheckoutRequest[] } {
  const checkouts: CheckoutRequest[] = [];
  return {
    checkouts,
    live: options.live ?? false,
    async createCheckout(request): Promise<CheckoutSession> {
      if (options.fail) throw new Error("payment provider is down");
      checkouts.push(request);
      return { id: `cs_${request.householdId}`, url: `https://checkout.stripe.com/c/pay/cs_${request.householdId}` };
    },
    paidEvent(rawBody, signature): PaidEvent | null {
      if (signature !== "signed") throw new InvalidSignature("not signed");
      return JSON.parse(rawBody) as PaidEvent | null;
    },
  };
}

export function memoryDoor(result?: GrantResult): DoorAccess & { readonly grants: string[]; readonly revoked: string[] } {
  const grants: string[] = [];
  const revoked: string[] = [];
  return {
    grants,
    revoked,
    async grant({ email, personId, season }) {
      grants.push(email);
      return result ?? { ok: true, keyId: `key-${season}-${personId}` };
    },
    revoke: async (keyId) => (revoked.push(keyId), { ok: true }),
  };
}

export function memoryFederation(answer: (member: FederationMember) => FederationResult): FederationRegistry & { readonly received: FederationMember[] } {
  const received: FederationMember[] = [];
  return { received, upsertMember: async (member) => (received.push(member), answer(member)) };
}

export function memoryMailer(): Mailer & { readonly sent: Mail[] } {
  const sent: Mail[] = [];
  return { sent, send: async (mail) => void sent.push({ ...mail }) };
}

type OutboxRow = QueuedMail & { status: "pending" | "sending" | "sent" | "failed"; attempts: number; lastError: string | null; sentAt: Date | null; nextAttemptAt: Date; createdAt: Date };

/** The outbox as the Postgres adapter keeps it, row for row; `rows` is there for tests to look into. */
export function memoryOutbox(): MailOutbox & { readonly rows: Map<string, OutboxRow> } {
  const rows = new Map<string, OutboxRow>();
  const sending = (id: string): OutboxRow | undefined => (rows.get(id)?.status === "sending" ? rows.get(id) : undefined);
  return {
    rows,
    async enqueue(mail) {
      if (rows.has(mail.id)) throw new Error(`duplicate outbox id ${mail.id}`);
      // Due at once, whatever the caller's clock says, as in Postgres ('epoch').
      rows.set(mail.id, { ...mail, payload: structuredClone(mail.payload), status: "pending", attempts: 0, lastError: null, sentAt: null, nextAttemptAt: new Date(0), createdAt: new Date() });
    },
    async claim(now, limit, leaseUntil) {
      const due = [...rows.values()]
        .filter((row) => (row.status === "pending" || row.status === "sending") && row.nextAttemptAt <= now)
        .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime())
        .slice(0, limit);
      for (const row of due) Object.assign(row, { status: "sending", attempts: row.attempts + 1, nextAttemptAt: leaseUntil });
      return due.map(({ id, to, template, payload, attempts }) => ({ id, to, template, payload: structuredClone(payload), attempts }));
    },
    async sent(id, at) {
      const row = sending(id);
      if (row) Object.assign(row, { status: "sent", sentAt: at, lastError: null });
    },
    async retry(id, at, error, counted) {
      const row = sending(id);
      if (row) Object.assign(row, { status: "pending", nextAttemptAt: at, lastError: error, attempts: row.attempts - (counted ? 0 : 1) });
    },
    async failed(id, error) {
      const row = sending(id);
      if (row) Object.assign(row, { status: "failed", lastError: error });
    },
    async usedSince(since) {
      return [...rows.values()].filter((row) => (row.status === "sent" && row.sentAt !== null && row.sentAt >= since) || row.status === "sending").length;
    },
    async purge(before) {
      let count = 0;
      for (const [id, row] of rows) {
        if ((row.status === "sent" && row.sentAt !== null && row.sentAt < before) || (row.status === "failed" && row.createdAt < before)) {
          rows.delete(id);
          count++;
        }
      }
      return count;
    },
  };
}

export function memoryIntake(options: { readonly fail?: boolean } = {}): SignupIntake & { readonly signups: IntakeSignup[] } {
  const signups: IntakeSignup[] = [];
  return {
    signups,
    async accept(signup) {
      if (options.fail) throw new Error("the registry is unreachable");
      signups.push(signup);
    },
  };
}

/** Keeps every line, scrubbed exactly as a real logger would write it. */
export function memoryLogger(): { readonly log: Logger; readonly lines: string[] } {
  const lines: string[] = [];
  return { lines, log: (level, event, fields) => void lines.push(line(record(level, event, fields))) };
}

/** At most `max` attempts per key in each window of `windowMs`; without a window, for as long as it lives. */
export function memoryLimiter(max: number, windowMs = Number.POSITIVE_INFINITY, now: () => number = Date.now): RateLimiter {
  const used = new Map<string, { count: number; resetAt: number }>();
  return {
    async consume(key) {
      const at = now();
      // Forget windows that have closed, so the map holds only keys seen lately.
      if (used.size > 1000) for (const [k, entry] of used) if (entry.resetAt <= at) used.delete(k);
      const entry = used.get(key);
      const current = entry && entry.resetAt > at ? entry : { count: 0, resetAt: at + windowMs };
      current.count++;
      used.set(key, current);
      return current.count <= max;
    },
  };
}

/** The database's copy of the fault reports; `rows` is there for tests to look into. */
export function memoryFaultReports(): FaultReports & { readonly rows: Map<string, FaultReport & { inSheetAt: Date | null }> } {
  const rows = new Map<string, FaultReport & { inSheetAt: Date | null }>();
  const alerted = new Set<string>();
  return {
    rows,
    async add(report) {
      if (rows.has(report.id) || [...rows.values()].some((row) => row.reference === report.reference)) throw new Error(`duplicate fault report ${report.id}`);
      rows.set(report.id, { ...structuredClone(report), inSheetAt: null });
    },
    async notInSheet(limit) {
      return [...rows.values()]
        .filter((row) => row.inSheetAt === null)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, limit)
        .map(({ inSheetAt: _, ...report }) => structuredClone(report));
    },
    async inSheet(id, at) {
      const row = rows.get(id);
      if (row) row.inSheetAt = at;
    },
    async alertOnce(id) {
      if (!rows.has(id) || alerted.has(id)) return false;
      alerted.add(id);
      return true;
    },
    async forgetReporters(before) {
      let count = 0;
      for (const row of rows.values()) {
        if (row.createdAt < before && (row.name !== null || row.email !== null)) {
          Object.assign(row, { name: null, email: null });
          count++;
        }
      }
      return count;
    },
  };
}

/**
 * The board's spreadsheet of reports: an appended report is a row with status "Ny". A test edits
 * `table` to stand for the board's changes, and sets `fail` to make Google unreachable.
 */
export function memoryReportSheet(): ReportSheet & { readonly table: FaultReportRow[]; readonly appended: FaultReport[]; fail: boolean } {
  const table: FaultReportRow[] = [];
  const appended: FaultReport[] = [];
  const sheet = {
    table,
    appended,
    fail: false,
    async append(report: FaultReport) {
      if (sheet.fail) throw new Error("Google Sheets append 503");
      appended.push(report);
      const reportedOn = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Stockholm", dateStyle: "short" }).format(report.createdAt);
      table.push({ reference: report.reference, what: report.what, description: report.description, reportedOn, status: "Ny", listed: report.listed });
    },
    async rows() {
      if (sheet.fail) throw new Error("Google Sheets read 503");
      return [...table];
    },
  };
  return sheet;
}

export function memoryPhotos(): PhotoStore & { readonly stored: Map<string, Photo & { readonly body: Uint8Array }> } {
  const stored = new Map<string, Photo & { readonly body: Uint8Array }>();
  return {
    stored,
    put: async (key, photo, contentType) => void stored.set(key, { body: new Uint8Array(await photo.arrayBuffer()), contentType }),
    get: async (key) => stored.get(key) ?? null,
  };
}

/** Passes every token but "fail", and keeps what it was asked. */
export function memoryCaptcha(): Captcha & { readonly asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    passes: async (token, clientIp) => (asked.push(`${token}@${clientIp}`), token !== "" && token !== "fail"),
  };
}
