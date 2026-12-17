/**
 * The service as a Cloudflare Worker. `fetch` answers the club site's form, and sends the mail a
 * signup queued once the answer is out; `scheduled` (a Cron Trigger, hourly) sends what is still
 * due, the retries. Hourly, not every minute: Neon's free compute sleeps after five idle minutes,
 * and a query every minute would keep it awake past the plan's monthly hours.
 *
 * Configuration comes from the Worker's environment: plain values in wrangler.jsonc, secrets with
 * `wrangler secret put`. A missing one fails every request with a 500 and a log line that names
 * it, rather than a half-configured answer.
 *
 * PAYMENT is the club's flag for how members pay, and picks the checkout (src/checkout.ts).
 * "manual" (the default): Swish or bankgiro, checked by hand (Deps.manual); the signup counts at
 * once, so the keys come at signup; the card flow's other parts refuse every call, and the payment
 * webhook answers 404. "card": Stripe Checkout and the member registry in Postgres; the signup
 * counts when Stripe says it is paid, and each paid household is also written to the board's
 * spreadsheet. Either way every member then gets the clubhouse key from Parakey (skipped unless
 * PARAKEY_TOKEN is set) and the confirmation (src/confirmation.ts).
 */
import pg from "pg";
import type { QueryResultRow } from "pg";

import { idrottsarenanPending } from "./adapters/idrottsarenan.ts";
import { otlpLogger } from "./adapters/otlp.ts";
import { parakeyDoor } from "./adapters/parakey.ts";
import { oneConnection, postgresFaultReports, postgresOutbox, postgresRegistry, verifyFull } from "./adapters/postgres.ts";
import type { Queryable } from "./adapters/postgres.ts";
import { r2Photos } from "./adapters/r2.ts";
import type { R2Like } from "./adapters/r2.ts";
import { resendMailer } from "./adapters/resend.ts";
import { sheetsFaultReports, sheetsIntake } from "./adapters/sheets.ts";
import { stripePayments } from "./adapters/stripe.ts";
import { turnstile } from "./adapters/turnstile.ts";
import { clubConfig, MANUAL_PAYMENT } from "./club.ts";
import type { Deps, FaultReportDeps } from "./deps.ts";
import { reportChores } from "./reports.ts";
import { handle } from "./http.ts";
import { consoleLogger } from "./log.ts";
import { drainMail, MAIL_FROM, MAIL_REPLY_TO, purgeMail, queueThenSend } from "./mail.ts";
import { aesGcmSealer } from "./pnr.ts";
import type { DoorAccess, Logger, RateLimiter } from "./ports.ts";
import { purgeAbandoned } from "./signup.ts";

type Env = {
  readonly SITE_ORIGIN?: string;
  /** Neon's pooled connection string. */
  readonly DATABASE_URL?: string;
  /** Cloudflare Hyperdrive in front of Neon, when bound in wrangler.jsonc: used instead of DATABASE_URL. */
  readonly HYPERDRIVE?: { readonly connectionString: string };
  readonly RESEND_API_KEY?: string;
  readonly MAIL_FROM?: string;
  readonly MAIL_REPLY_TO?: string;
  readonly GOOGLE_SHEET_ID?: string;
  readonly GOOGLE_SHEET_TAB?: string;
  readonly GOOGLE_CLIENT_EMAIL?: string;
  readonly GOOGLE_PRIVATE_KEY?: string;
  readonly OTLP_ENDPOINT?: string;
  readonly OTLP_INSTANCE_ID?: string;
  readonly OTLP_TOKEN?: string;
  /** "manual" (the default) or "card". */
  readonly PAYMENT?: string;
  readonly STRIPE_SECRET_KEY?: string;
  readonly STRIPE_WEBHOOK_SECRET?: string;
  /** 32 bytes, base64: seals the personnummer in the registry. Losing it makes them unreadable. */
  readonly SEALING_KEY?: string;
  /** The code of the gym's lock, for the mails of a signup with gym (Deps.gymCode). */
  readonly GYM_CODE?: string;
  /** The gym's booking calendar, for the same mails (Deps.gymBookingUrl). */
  readonly GYM_BOOKING_URL?: string;
  readonly PARAKEY_TOKEN?: string;
  readonly PARAKEY_DOMAIN_ID?: string;
  readonly PARAKEY_ACCESS_ID?: string;
  /** Who may be given a clubhouse key: "everyone", or addresses separated by commas. Unset: nobody. */
  readonly PARAKEY_ALLOWED_EMAILS?: string;
  /** The spreadsheet of the clubhouse's fault reports, and its tab; the service account is the signups'. */
  readonly REPORTS_SHEET_ID?: string;
  readonly REPORTS_SHEET_TAB?: string;
  /** The sites that show the page for fault reports, separated by commas: they may read the list and send reports. */
  readonly REPORTS_ORIGINS?: string;
  /** Turnstile's secret key, for the report form's robot check. */
  readonly TURNSTILE_SECRET?: string;
  /** The R2 bucket of the reports' photos (wrangler.jsonc, `r2_buckets`). */
  readonly REPORT_PHOTOS?: R2Like;
  /** Cloudflare's rate limiting binding for the signup form and the fault reports (wrangler.jsonc, `ratelimits`). */
  readonly SIGNUP_LIMITER?: { limit(options: { readonly key: string }): Promise<{ readonly success: boolean }> };
};

/** The part of the Workers runtime this file uses. */
type Context = { waitUntil(promise: Promise<unknown>): void };

function required<K extends keyof Env>(env: Env, names: readonly K[]): { [P in K]-?: string } {
  const missing = names.filter((name) => typeof env[name] !== "string" || env[name] === "");
  if (missing.length > 0) throw new Error(`missing configuration: ${missing.join(", ")}`);
  return Object.fromEntries(names.map((name) => [name, env[name]])) as unknown as { [P in K]-?: string };
}

/**
 * One database connection per invocation, opened by the first query and closed after the answer:
 * a Worker may not keep a socket from one request to the next.
 */
export function connection(url: string, log: Logger, newClient = (config: pg.ClientConfig): pg.Client => new pg.Client(config)): Queryable & { end(): Promise<void> } {
  let client: Promise<pg.Client> | null = null;
  // Set before the connection is closed on purpose: the socket then reports "This socket has been
  // closed." (at the end of every cron run, seen 2026-12-12), which is not a lost connection.
  let closing = false;
  const open = (): Promise<pg.Client> =>
    (client ??= (async () => {
      // Bounded, so a database that does not answer fails the query instead of holding the invocation.
      const c = newClient({ connectionString: verifyFull(url), connectionTimeoutMillis: 5_000, query_timeout: 10_000 });
      // A connection dropped between queries is reported, not thrown at the runtime.
      c.on("error", (error) => {
        if (!closing) log("error", "db.connection_lost", { error: error.message });
      });
      await c.connect();
      return c;
    })());
  return {
    query: async <R extends QueryResultRow>(text: string, values?: unknown[]) => (await open()).query<R>(text, values),
    end: async () => {
      closing = true;
      if (client) await (await client).end();
    },
  };
}

/** A part of the card flow that is not wired: any call fails, loudly, and none is expected. */
const notWired = <T extends object>(name: string): T =>
  new Proxy({} as T, {
    get: (_target, property) =>
      property === "then" ? undefined : property === "live" ? false : () => { throw new Error(`${name}.${String(property)}: the card flow is not wired in this deployment`); },
  });

/** What lives as long as the isolate: the logger, the spreadsheets' access tokens and the report list's cache. */
type Isolate = { readonly log: Logger; readonly flush: () => Promise<void>; readonly intake: ReturnType<typeof sheetsIntake>; readonly reportSheet: ReturnType<typeof sheetsFaultReports> | null };
let isolate: Isolate | null = null;

function isolateParts(env: Env): Isolate {
  if (isolate) return isolate;
  const write = (text: string): void => console.log(text);
  const otlp =
    env.OTLP_ENDPOINT && env.OTLP_INSTANCE_ID && env.OTLP_TOKEN
      ? otlpLogger({ endpoint: env.OTLP_ENDPOINT, instanceId: env.OTLP_INSTANCE_ID, token: env.OTLP_TOKEN, service: "fff-api", environment: "production", write })
      : null;
  const google = required(env, ["GOOGLE_SHEET_ID", "GOOGLE_SHEET_TAB", "GOOGLE_CLIENT_EMAIL", "GOOGLE_PRIVATE_KEY"]);
  isolate = {
    log: otlp?.log ?? consoleLogger(write),
    flush: otlp?.flush ?? (async () => undefined),
    // A key pasted from Google's JSON file has its line breaks written as \n.
    intake: sheetsIntake({ spreadsheetId: google.GOOGLE_SHEET_ID, tab: google.GOOGLE_SHEET_TAB, clientEmail: google.GOOGLE_CLIENT_EMAIL, privateKey: google.GOOGLE_PRIVATE_KEY.replaceAll("\\n", "\n") }),
    reportSheet: env.REPORTS_SHEET_ID
      ? sheetsFaultReports({ spreadsheetId: env.REPORTS_SHEET_ID, tab: env.REPORTS_SHEET_TAB || "Felanmälningar", clientEmail: google.GOOGLE_CLIENT_EMAIL, privateKey: google.GOOGLE_PRIVATE_KEY.replaceAll("\\n", "\n") })
      : null,
  };
  return isolate;
}

/**
 * The signup limit, counted by Cloudflare and shared by every isolate in a location, where a count
 * in memory would be one isolate's. Approximate: a burst passes far more than the limit before the
 * count is shared (DECISIONS.md, 2026-11-29), so it slows a script down rather than stopping it.
 */
function rateLimit(env: Env): RateLimiter {
  const binding = env.SIGNUP_LIMITER;
  if (!binding) throw new Error("missing configuration: SIGNUP_LIMITER");
  return { consume: async (key) => (await binding.limit({ key })).success };
}

/**
 * The clubhouse's fault reports, once the spreadsheet, Turnstile, the photo bucket and the sites are all
 * there; until then they are off and their routes answer 404, and the rest of the service runs. The
 * bucket and the sites are in wrangler.jsonc, so the two secrets turn the reports on: quiet while
 * neither is set, a warning when one is set without the rest.
 */
export function reportParts(env: Env, db: Queryable, sheet: Isolate["reportSheet"], notify: string, log: Logger): FaultReportDeps | undefined {
  const names = ["REPORTS_SHEET_ID", "TURNSTILE_SECRET", "REPORT_PHOTOS", "REPORTS_ORIGINS"] as const;
  if (!sheet || !env.REPORT_PHOTOS || !env.TURNSTILE_SECRET || !env.REPORTS_ORIGINS) {
    if (env.REPORTS_SHEET_ID || env.TURNSTILE_SECRET) log("warn", "config.reports_incomplete", { missing: names.filter((name) => !env[name]).join(", ") });
    return undefined;
  }
  return {
    store: postgresFaultReports(db),
    sheet,
    photos: r2Photos(env.REPORT_PHOTOS),
    captcha: turnstile(env.TURNSTILE_SECRET),
    origins: env.REPORTS_ORIGINS.split(",").map((origin) => origin.trim()).filter(Boolean),
    notify,
  };
}

/** A door that grants nothing: Parakey is not configured. Not a fault, so nobody is alerted. */
const noDoor: DoorAccess = {
  allows: () => false,
  grant: async () => ({ ok: false, skipped: true, error: "skipped: Parakey is not configured" }),
  revoke: async () => ({ ok: true }),
};

function door(env: Env, clubSlug: string): DoorAccess {
  if (!env.PARAKEY_TOKEN) return noDoor;
  const { PARAKEY_DOMAIN_ID, PARAKEY_ACCESS_ID } = required(env, ["PARAKEY_DOMAIN_ID", "PARAKEY_ACCESS_ID"]);
  const allowed = (env.PARAKEY_ALLOWED_EMAILS ?? "").trim();
  return parakeyDoor({
    baseUrl: "https://api.parakey.co",
    token: env.PARAKEY_TOKEN,
    domainId: PARAKEY_DOMAIN_ID,
    accessId: PARAKEY_ACCESS_ID,
    clubSlug,
    allowedEmails: allowed === "everyone" ? "everyone" : allowed.split(",").map((e) => e.trim()).filter(Boolean),
  });
}

/** The parts that depend on how members pay. Exported for the test that pins its wiring. */
export function payment(env: Env, db: Queryable, intake: Isolate["intake"], clubSlug: string): Pick<Deps, "manual" | "board" | "payments" | "door" | "registry" | "sealer"> {
  const mode = env.PAYMENT || "manual";
  if (mode === "manual") {
    return { manual: { intake, ...MANUAL_PAYMENT }, payments: notWired("payments"), door: door(env, clubSlug), registry: notWired("registry"), sealer: notWired("sealer") };
  }
  if (mode !== "card") throw new Error(`PAYMENT must be "manual" or "card", not "${mode}"`);
  const { STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, SEALING_KEY } = required(env, ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "SEALING_KEY"]);
  return {
    manual: null,
    board: intake,
    payments: stripePayments({ secretKey: STRIPE_SECRET_KEY, webhookSecret: STRIPE_WEBHOOK_SECRET }),
    door: door(env, clubSlug),
    registry: postgresRegistry(oneConnection(db)),
    sealer: aesGcmSealer(Buffer.from(SEALING_KEY, "base64")),
  };
}

function invocation(env: Env): { readonly deps: Deps; readonly done: () => Promise<unknown> } {
  const { SITE_ORIGIN, RESEND_API_KEY } = required(env, ["SITE_ORIGIN", "RESEND_API_KEY"]);
  const url = env.HYPERDRIVE?.connectionString ?? required(env, ["DATABASE_URL"]).DATABASE_URL;
  const parts = isolateParts(env);
  const db = connection(url, parts.log);
  const queue = queueThenSend(postgresOutbox(db));
  const pending: Promise<unknown>[] = [];
  const club = clubConfig(SITE_ORIGIN, new Date());
  const replyTo = env.MAIL_REPLY_TO || MAIL_REPLY_TO;
  const faultReports = reportParts(env, db, parts.reportSheet, replyTo, parts.log);
  const deps: Deps = {
    club,
    ...payment(env, db, parts.intake, club.slug),
    federation: idrottsarenanPending,
    outbox: queue.outbox,
    mailer: resendMailer({ apiKey: RESEND_API_KEY, from: env.MAIL_FROM || MAIL_FROM, replyTo }),
    limiter: rateLimit(env),
    now: () => new Date(),
    newId: () => crypto.randomUUID(),
    log: parts.log,
    alert: async (subject, detail) => parts.log("error", "alert", { subject, detail }),
    background: (work) => void pending.push(work),
    ...(env.GYM_CODE?.trim() ? { gymCode: env.GYM_CODE.trim() } : {}),
    ...(env.GYM_BOOKING_URL?.trim() ? { gymBookingUrl: env.GYM_BOOKING_URL.trim() } : {}),
    ...(faultReports ? { faultReports } : {}),
  };
  // Work that outlived the answer settles first (the queueing may be part of it), then what was
  // queued is sent, and only then does the connection close.
  const sendQueued = (): Promise<unknown> => queue.sendQueued(deps).catch((error: unknown) => parts.log("error", "mail.drain_failed", { error: message(error) }));
  return { deps, done: () => Promise.allSettled(pending).then(sendQueued).then(() => Promise.allSettled([db.end(), parts.flush()])) };
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export default {
  async fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    let run: ReturnType<typeof invocation>;
    try {
      run = invocation(env);
    } catch (error) {
      console.log(JSON.stringify({ time: new Date().toISOString(), level: "error", event: "config.invalid", error: message(error) }));
      return new Response(JSON.stringify({ error: "not configured" }), { status: 500, headers: { "Content-Type": "application/json" } });
    }
    // Cloudflare sets the visitor's address; nothing in front of the Worker can forge it.
    const response = await handle(run.deps, request, request.headers.get("cf-connecting-ip") ?? "");
    ctx.waitUntil(run.done());
    return response;
  },

  async scheduled(_controller: unknown, env: Env, _ctx: Context): Promise<void> {
    const run = invocation(env);
    try {
      const drained = await drainMail(run.deps);
      const purged = await purgeMail(run.deps);
      // With card payment, signups never paid go after four days (signup.ts, purgeAbandoned).
      const unpaidPurged = run.deps.manual ? 0 : await purgeAbandoned(run.deps);
      // The fault reports on their own: a spreadsheet that fails must not look like the mail failing.
      const reported = run.deps.faultReports ? await reportChores(run.deps, run.deps.faultReports).catch((error: unknown) => (run.deps.log("error", "reports.cron_failed", { error: message(error) }), null)) : null;
      // A line every run, even with nothing to send: the heartbeat Grafana alerts on when it stops,
      // whether the schedule stopped or the run failed before it got here.
      run.deps.log("info", "cron.ran", { ...drained, purged, unpaidPurged, reportsWritten: reported?.written ?? 0, reportsUnwritten: reported?.unwritten ?? 0, reportsForgotten: reported?.forgotten ?? 0 });
    } catch (error) {
      run.deps.log("error", "mail.drain_failed", { error: message(error) });
    } finally {
      await run.done();
    }
  },
};
