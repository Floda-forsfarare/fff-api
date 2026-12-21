/**
 * The ports: everything the membership logic needs from the outside world, as interfaces.
 *
 * The core (signup.ts, paid.ts, outbox.ts) imports only this file. Stripe, Parakey, Idrottsarenan
 * and the database are adapters behind these interfaces, so each can be replaced, or faked in a
 * test, without touching a rule about money or doors.
 */

export type FeeLine = { readonly label: string; readonly amountKr: number };

// ---------- Payments (Stripe) ----------

export type CheckoutRequest = {
  /** Joins the payment back to the signup when the webhook arrives. Also the idempotency key. */
  readonly householdId: string;
  readonly lines: readonly FeeLine[];
  readonly email: string;
  readonly successUrl: string;
  readonly cancelUrl: string;
};

/** The provider's checkout page for one signup. */
export type CheckoutSession = { readonly id: string; readonly url: string };

export type PaidEvent = {
  readonly eventId: string;
  readonly checkoutId: string;
  readonly householdId: string;
  readonly amountKr: number;
  readonly live: boolean;
};

/** The webhook body was not signed by the payment provider. Answer 400 and do nothing. */
export class InvalidSignature extends Error {}

export interface Payments {
  /** Whether this adapter moves real money. A test event must never be recorded by a live one. */
  readonly live: boolean;
  createCheckout(request: CheckoutRequest): Promise<CheckoutSession>;
  /**
   * Verify and read a webhook delivery. Throws InvalidSignature for a body that is not the
   * provider's; returns null for a genuine event that is not "this checkout has been paid".
   */
  paidEvent(rawBody: string, signature: string, now: Date): PaidEvent | null;
}

// ---------- Door access (Parakey) ----------

export type GrantResult =
  | { readonly ok: true; readonly keyId: string }
  /** `skipped`: deliberately not attempted (test-phase allowlist), so not a fault to alert on. */
  | { readonly ok: false; readonly skipped: boolean; readonly error: string };

export type RevokeResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

export interface DoorAccess {
  /**
   * Must be safe to repeat: a second grant for the same person and season returns the same key.
   * Two grants for the same person at the same time are not safe; the caller runs them in turn.
   */
  grant(key: { readonly email: string; readonly personId: string; readonly season: number }): Promise<GrantResult>;
  /**
   * Whether `grant` would ask the door system about this address at all, answered without asking it
   * (false: `grant` skips it at once). A door without it is taken to ask about every address.
   */
  allows?(email: string): boolean;
  /** Must be safe to repeat: revoking a key that is already gone is a success. */
  revoke(keyId: string): Promise<RevokeResult>;
}

// ---------- The member registry (our own database, the source of truth) ----------

export type GymAccess = {
  /** Persisted at signup and never recomputed: a price derived from "now" changes with the month. */
  readonly priceKr: number;
  readonly status: "pending" | "granted";
  /** The last day of the season, as YYYY-MM-DD. */
  readonly expiresOn: string;
};

export type Person = {
  readonly id: string;
  readonly primary: boolean;
  readonly firstName: string;
  readonly lastName: string;
  readonly birthYear: number;
  readonly email: string | null;
  readonly phone: string | null;
  /** Personnummer, sealed (see Sealer). Never stored, logged or returned in the clear. */
  readonly personnummerSealed: string;
  readonly guardianName: string | null;
  readonly guardianContact: string | null;
  readonly tavlingslicens: boolean;
  readonly paddlingGroups: readonly string[];
  readonly gym: GymAccess | null;
  /**
   * The Parakey key this person opens the clubhouse with, gym or not. One key may be shared by
   * everyone in a household at the same address (confirmedHousehold), so revoking or retrying goes by
   * key, after checking that nobody else holding it should keep access. Never by person alone.
   */
  readonly doorKeyId: string | null;
  readonly doorError: string | null;
};

export type Household = {
  readonly id: string;
  readonly season: number;
  readonly planCode: string;
  /** 1 to 12: the month the signup was priced as. */
  readonly signupMonth: number;
  readonly lines: readonly FeeLine[];
  readonly totalKr: number;
  readonly paid: boolean;
  readonly createdAt: Date;
  readonly people: readonly Person[];
};

export type OutboxEntry = {
  readonly id: string;
  readonly householdId: string;
  readonly personId: string;
  readonly attempts: number;
  readonly nextAttemptAt: Date;
  readonly lastError: string | null;
};

export type OutboxOutcome =
  | { readonly kind: "delivered"; readonly ref: string; readonly via: "api" | "export" }
  | { readonly kind: "retry"; readonly at: Date; readonly error: string }
  /** The federation refused the data itself. Retrying cannot help; a person has to look. */
  | { readonly kind: "failed"; readonly error: string };

export interface MemberRegistry {
  /** One transaction: the household and all its people land together or not at all. Unpaid. */
  createHousehold(household: Household): Promise<void>;
  household(id: string): Promise<Household | null>;
  /**
   * One transaction: record the payment, mark the household paid, turn pending gym access into
   * granted, and put one federation outbox entry per person in the queue.
   *
   * The checkout id is unique. A second delivery of the same payment changes nothing and answers
   * "replay"; that uniqueness, not a check before the write, is what makes the webhook idempotent.
   */
  recordPayment(payment: {
    readonly householdId: string;
    readonly checkoutId: string;
    readonly amountKr: number;
    readonly at: Date;
  }): Promise<"recorded" | "replay" | "unknown-household">;
  recordDoor(personId: string, outcome: { readonly keyId: string } | { readonly error: string }): Promise<void>;
  /** True exactly once per household, for whoever asks first: the right to send its receipt. */
  claimReceipt(householdId: string): Promise<boolean>;
  /**
   * Hold the household's door and receipt step until `until`, or answer false while another
   * delivery of the payment holds it. Shared by every process, unlike a lock in memory: a Worker
   * runs in many isolates. A holder that dies loses the hold when `until` has passed.
   */
  claimFollowUp(householdId: string, now: Date, until: Date): Promise<boolean>;
  /** Give the hold back once the step is done; only the caller's own (`until` as claimed), never one taken over since. */
  releaseFollowUp(householdId: string, until: Date): Promise<void>;
  /** Entries not yet delivered or failed; with `dueBy`, only those whose next attempt has come. */
  outbox(dueBy: Date | null, limit: number): Promise<readonly OutboxEntry[]>;
  settleOutbox(entryId: string, outcome: OutboxOutcome): Promise<void>;
  /**
   * Delete households that were never paid and were created before `olderThan`. An abandoned
   * checkout leaves a personnummer behind, and there is no reason to keep it. Returns the count.
   */
  purgeUnpaid(olderThan: Date): Promise<number>;
}

// ---------- Signups handed to the board (while payment is by hand) ----------

export type IntakePerson = {
  readonly primary: boolean;
  readonly firstName: string;
  readonly lastName: string;
  /** Twelve digits, in the clear: the board's registry is where it is read. */
  readonly personnummer: string;
  readonly email: string | null;
  readonly phone: string | null;
  readonly guardianName: string | null;
  readonly guardianContact: string | null;
  /** The groups' names, as the board reads them in the spreadsheet (paddlingGroupNames). */
  readonly paddlingGroups: readonly string[];
  readonly tavlingslicens: boolean;
  /** What gym access costs this person, or null when they did not ask for it. */
  readonly gymKr: number | null;
  /** Where this person's clubhouse key goes: their own address, else the one who signed up's. */
  readonly keyEmail: string | null;
};

export type IntakeSignup = {
  /** What the member writes on the payment, so the treasurer can match it. Says nothing about the person. */
  readonly reference: string;
  readonly season: number;
  readonly planName: string;
  readonly receivedAt: Date;
  readonly totalKr: number;
  /** YYYY-MM-DD when the member asked to pay later, else null. */
  readonly payLaterBy: string | null;
  /** What the board's "Betald" column says when the payment is already known (a card payment); absent while the board checks by hand. */
  readonly paid?: string;
  readonly people: readonly IntakePerson[];
};

/**
 * Where a signup goes while the board keeps the registry and checks payments by hand (today: a
 * spreadsheet). Must either take the whole signup or throw: the member is told to try again.
 */
export interface SignupIntake {
  accept(signup: IntakeSignup): Promise<void>;
}

// ---------- The federation's registry (Idrottsarenan) ----------

export type FederationMember = {
  readonly personnummer: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly email: string | null;
  readonly guardianName: string | null;
  readonly guardianContact: string | null;
  readonly season: number;
};

export type FederationResult =
  | { readonly ok: true; readonly ref: string }
  /** `retry`: the fault is theirs or the network's, and the same call may work later. */
  | { readonly ok: false; readonly retry: boolean; readonly error: string };

export interface FederationRegistry {
  /** Must be safe to repeat: reporting a person who is already registered is a success. */
  upsertMember(member: FederationMember): Promise<FederationResult>;
}

// ---------- The rest ----------

// ---------- Mail: an outbox, drained on a schedule (src/mail.ts) ----------

/** An image carried inside a mail and shown by its content id (`<img src="cid:…">`). */
export type InlineImage = { readonly contentId: string; readonly filename: string; readonly contentType: string; readonly base64: string };

/**
 * One message as the provider gets it: the text, and an HTML version with its inline images when
 * there is one. A second send with the same idempotency key delivers nothing more.
 */
export type Mail = {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  readonly inline?: readonly InlineImage[];
  readonly idempotencyKey: string;
};

/**
 * The provider refused the message. Without `retryAt` no later attempt can help (a malformed
 * address); with it, sending is paused until then (a quota, a rate limit, a sender domain not yet
 * verified), which is no fault of this message.
 * Any other error from a Mailer is worth another attempt.
 */
export class MailRefused extends Error {
  readonly retryAt: Date | null;
  constructor(message: string, retryAt: Date | null = null) {
    super(message);
    this.retryAt = retryAt;
  }
}

/** Hands one message to the provider. Only the drain calls it: a use case queues mail in the MailOutbox. */
export interface Mailer {
  send(mail: Mail): Promise<void>;
}

/** A message waiting to be sent. `template` and `payload` become its subject and text only when it is sent. */
export type QueuedMail = { readonly id: string; readonly to: string; readonly template: string; readonly payload: unknown };

export interface MailOutbox {
  /** Queue one message. Never sends. */
  enqueue(mail: QueuedMail): Promise<void>;
  /**
   * Take up to `limit` messages that are due, skipping any that another drain holds, and lease them
   * until `leaseUntil`: if the drain dies mid-send they are due again then. Each claim counts an attempt.
   */
  claim(now: Date, limit: number, leaseUntil: Date): Promise<readonly (QueuedMail & { readonly attempts: number })[]>;
  sent(id: string, at: Date): Promise<void>;
  /** Due again at `at`. `counted` is false when the provider paused sending (a quota): the attempt is given back. */
  retry(id: string, at: Date, error: string, counted: boolean): Promise<void>;
  failed(id: string, error: string): Promise<void>;
  /** Messages sent since `since` plus those being sent now: what the provider's daily quota has used, or is about to. */
  usedSince(since: Date): Promise<number>;
  /** Delete settled messages from before `before`; they hold names, amounts and addresses. Returns how many. */
  purge(before: Date): Promise<number>;
}

/** Seals a secret for storage. `context` binds it to its row: a value moved elsewhere will not open. */
export interface Sealer {
  seal(plain: string, context: string): string;
  open(sealed: string, context: string): string;
}

export type LogLevel = "info" | "warn" | "error";
export type LogFields = Readonly<Record<string, string | number | boolean | null>>;

/**
 * Record that something happened: an event name and a few fields (ids, amounts, outcomes).
 * Never throws and never waits. Never hand it a personnummer, a name, an address or a secret.
 */
export type Logger = (level: LogLevel, event: string, fields?: LogFields) => void;

export interface RateLimiter {
  /** Count one attempt against `key`; false when the key has used up its allowance. */
  consume(key: string): Promise<boolean>;
}

// ---------- The clubhouse's fault reports ----------

/** A fault report as it was sent. The name and email are optional, and never shown on the site. */
export type FaultReport = {
  readonly id: string;
  readonly reference: string;
  readonly what: string;
  readonly description: string;
  /** Where the photos are shown to the board (GET /api/reports/photos/<key>), in the order sent. */
  readonly photoUrls: readonly string[];
  readonly name: string | null;
  readonly email: string | null;
  /** Whether the site's page may list it: the reporter's choice in the form. */
  readonly listed: boolean;
  readonly createdAt: Date;
};

/** The copy of every report, in the database. */
export interface FaultReports {
  add(report: FaultReport): Promise<void>;
  /** Reports not yet written to the board's spreadsheet, oldest first. */
  notInSheet(limit: number): Promise<readonly FaultReport[]>;
  inSheet(id: string, at: Date): Promise<void>;
  /** Marks that a person was told the report is not in the spreadsheet: true the first time only. */
  alertOnce(id: string, at: Date): Promise<boolean>;
  /** Clears the reporter's name and email on reports from before `before`. Returns how many. */
  forgetReporters(before: Date): Promise<number>;
}

/** A report as the board's spreadsheet has it, with the status the board has set. */
export type FaultReportRow = {
  /** Empty in a row the board typed in: only a report from the form gets one. */
  readonly reference: string;
  readonly what: string;
  readonly description: string;
  /** YYYY-MM-DD, the day it came in ("Anmäld"), or null if the board wrote something else there. */
  readonly reportedOn: string | null;
  readonly status: string;
  /** Whether the page may list it, whatever its status ("Visas på sidan"). */
  readonly listed: boolean;
};

/** The board's spreadsheet of reports. */
export interface ReportSheet {
  append(report: FaultReport): Promise<void>;
  /** Every report in it, in the sheet's order. */
  rows(): Promise<readonly FaultReportRow[]>;
}

export type Photo = { readonly body: ReadableStream | Uint8Array; readonly contentType: string };

/** Where the photos of a report are kept. */
export interface PhotoStore {
  put(key: string, photo: Blob, contentType: string): Promise<void>;
  get(key: string): Promise<Photo | null>;
}

/** The check that a person, not a script, sent the form (Cloudflare Turnstile). */
export interface Captcha {
  /** Whether the token from the visitor's browser passes. Never throws: a check that cannot be made is a no. */
  passes(token: string, clientIp: string): Promise<boolean>;
}
