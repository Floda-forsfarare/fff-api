import type { Captcha, DoorAccess, FederationRegistry, FaultReports, ReportSheet, Logger, MailOutbox, Mailer, MemberRegistry, Payments, PhotoStore, RateLimiter, Sealer, SignupIntake } from "./ports.ts";
import type { ClubConfig } from "./pricing.ts";

/** Everything the core is handed. Production wires real adapters; tests wire adapters/memory.ts. */
export type Deps = {
  readonly club: ClubConfig;
  /**
   * Set while members pay by Swish or bankgiro and the board checks it by hand: a signup is then
   * handed to `intake` and answered with a payment reference. Null means card payment through
   * `payments`, where the registry, the door and the federation follow from the webhook.
   */
  readonly manual: { readonly intake: SignupIntake; readonly swish: string; readonly bankgiro: string } | null;
  /**
   * With card payment: where a paid household is also written for the board (its spreadsheet),
   * while the board still keeps its register there. Absent: nothing is written.
   */
  readonly board?: SignupIntake;
  readonly payments: Payments;
  readonly door: DoorAccess;
  readonly registry: MemberRegistry;
  readonly federation: FederationRegistry;
  /** Where use cases put mail. Only the drain (src/mail.ts) takes it out and hands it to `mailer`. */
  readonly outbox: MailOutbox;
  readonly mailer: Mailer;
  readonly sealer: Sealer;
  readonly limiter: RateLimiter;
  readonly now: () => Date;
  readonly newId: () => string;
  readonly log: Logger;
  /**
   * Work that may outlive the answer, such as queueing a confirmation the answer stopped waiting for.
   * A Worker keeps its invocation, and its database connection, alive until each piece settles; a
   * Node process lives on anyway, so there it may be left out.
   */
  readonly background?: (work: Promise<unknown>) => void;
  /** Tell a human that something needs them. Must not throw, and must never be given a personnummer. */
  readonly alert: (subject: string, detail: string) => Promise<void>;
  /**
   * The code of the gym's lock, put in the mails of a signup with gym. A secret (GYM_CODE), because
   * the repository is public. Absent: those mails say the code comes in the gym's Messenger group.
   */
  readonly gymCode?: string;
  /**
   * The gym's booking calendar, put in the same mails. A secret (GYM_BOOKING_URL) too: only members
   * are to have it (Erik, 2026-12-19). Absent: the mails do not mention the calendar.
   */
  readonly gymBookingUrl?: string;
  /** The clubhouse's fault reports (src/reports.ts). Absent: their routes answer 404 and the cron skips them. */
  readonly faultReports?: FaultReportDeps;
};

export type FaultReportDeps = {
  /** The database's copy of each report. */
  readonly store: FaultReports;
  readonly sheet: ReportSheet;
  readonly photos: PhotoStore;
  readonly captcha: Captcha;
  /** The sites whose pages may read the list and send a report: www, and the dev site while it lives. */
  readonly origins: readonly string[];
  /** Where the mail about a new report goes: the board (info@). */
  readonly notify: string;
};

/** What a use case answers: an HTTP status and a JSON body, with no HTTP machinery involved. */
export type Reply = { readonly status: number; readonly body: unknown };
