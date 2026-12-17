/**
 * A local server for trying the club site's form against this API: `npm run dev`, then start the
 * site with NEXT_PUBLIC_MEMBER_API=http://localhost:8787.
 *
 * By default nothing is real: no payment is taken, no door is opened, no mail is sent, signups
 * stay in memory, and the prices are example figures. Signups are taken the way the club starts
 * out, with payment by hand; PAYMENT=checkout switches to the card flow with a fake checkout.
 * Three things can be made real, each when its variables are set: the board's spreadsheet
 * (GOOGLE_SHEET_ID, GOOGLE_SHEET_TAB, GOOGLE_CLIENT_EMAIL, GOOGLE_PRIVATE_KEY), the mail outbox
 * (DATABASE_URL, a Postgres with migrations/ applied: `npm run migrate`) and sending mail
 * (RESEND_API_KEY, optionally MAIL_FROM and MAIL_REPLY_TO). Queued mail is drained once a minute,
 * as the scheduled job does in production: always when the outbox is in memory, and from Postgres
 * only with DRAIN=on and a Resend key, since that database may be the deployed service's. The registry is in memory unless REGISTRY names a SQLite file,
 * and the sealing key is new at every start unless SEALING_KEY (32 bytes, base64) is set; a file
 * kept across restarts needs the same key to open what it holds. Listens on 127.0.0.1 only.
 *
 * Logs go to stdout as JSON lines, and to Grafana Cloud as well when OTLP_ENDPOINT,
 * OTLP_INSTANCE_ID and OTLP_TOKEN are set (`npm run dev` reads them from .env if it exists).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";

import pg from "pg";

import { idrottsarenanPending } from "./adapters/idrottsarenan.ts";
import { clubConfig, MANUAL_PAYMENT } from "./club.ts";
import { memoryDoor, memoryIntake, memoryLimiter, memoryMailer, memoryOutbox, memoryPayments, memoryRegistry } from "./adapters/memory.ts";
import type { Deps } from "./deps.ts";
import { handle } from "./http.ts";
import { drainMail, MAIL_FROM, MAIL_REPLY_TO, purgeMail } from "./mail.ts";
import { consoleLogger } from "./log.ts";
import { otlpLogger } from "./adapters/otlp.ts";
import { sheetsIntake } from "./adapters/sheets.ts";
import { postgresOutbox, verifyFull } from "./adapters/postgres.ts";
import { resendMailer } from "./adapters/resend.ts";
import { sqliteRegistry } from "./adapters/sqlite.ts";
import { aesGcmSealer } from "./pnr.ts";

const PORT = Number(process.env["PORT"] ?? 8787);
const SITE_ORIGIN = process.env["SITE_ORIGIN"] ?? "http://localhost:3007";

const { OTLP_ENDPOINT, OTLP_INSTANCE_ID, OTLP_TOKEN } = process.env;
const otlp = OTLP_ENDPOINT && OTLP_INSTANCE_ID && OTLP_TOKEN ? otlpLogger({ endpoint: OTLP_ENDPOINT, instanceId: OTLP_INSTANCE_ID, token: OTLP_TOKEN, service: "fff-api", environment: "dev" }) : null;
const log = otlp?.log ?? consoleLogger();

const { GOOGLE_SHEET_ID, GOOGLE_SHEET_TAB, GOOGLE_CLIENT_EMAIL, GOOGLE_PRIVATE_KEY, DATABASE_URL, RESEND_API_KEY } = process.env;
const sheet = GOOGLE_SHEET_ID && GOOGLE_SHEET_TAB && GOOGLE_CLIENT_EMAIL && GOOGLE_PRIVATE_KEY;
const intake = sheet
  ? // A key copied out of Google's JSON file has its line breaks written as \n.
    sheetsIntake({ spreadsheetId: GOOGLE_SHEET_ID, tab: GOOGLE_SHEET_TAB, clientEmail: GOOGLE_CLIENT_EMAIL, privateKey: GOOGLE_PRIVATE_KEY.replaceAll("\\n", "\n") })
  : memoryIntake();
// The pooled connection (DATABASE_URL), as the deployed service uses; migrations use the direct one.
const pool = DATABASE_URL ? new pg.Pool({ connectionString: verifyFull(DATABASE_URL), max: 3, connectionTimeoutMillis: 5_000, query_timeout: 10_000 }) : null;
const outbox = pool ? postgresOutbox(pool) : memoryOutbox();
const mailer = RESEND_API_KEY
  ? resendMailer({ apiKey: RESEND_API_KEY, from: process.env["MAIL_FROM"] || MAIL_FROM, replyTo: process.env["MAIL_REPLY_TO"] || MAIL_REPLY_TO })
  : memoryMailer();
const manual = process.env["PAYMENT"] === "checkout" ? null : { intake, ...MANUAL_PAYMENT };

const deps: Deps = {
  club: clubConfig(SITE_ORIGIN, new Date()),
  manual,
  payments: memoryPayments(),
  door: memoryDoor(),
  registry: process.env["REGISTRY"] ? sqliteRegistry(process.env["REGISTRY"]) : memoryRegistry(),
  federation: idrottsarenanPending,
  outbox,
  mailer,
  sealer: aesGcmSealer(process.env["SEALING_KEY"] ? Buffer.from(process.env["SEALING_KEY"], "base64") : randomBytes(32)),
  limiter: memoryLimiter(1000),
  now: () => new Date(),
  newId: randomUUID,
  log,
  alert: async (subject, detail) => log("error", "alert", { subject, detail }),
  ...(process.env["GYM_CODE"]?.trim() ? { gymCode: process.env["GYM_CODE"].trim() } : {}),
  ...(process.env["GYM_BOOKING_URL"]?.trim() ? { gymBookingUrl: process.env["GYM_BOOKING_URL"].trim() } : {}),
};

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
  const method = req.method ?? "GET";
  const body = method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) };
  // The club per request, as the Worker builds it: a server left running into December sells the
  // next season, in step with paying later.
  const response = await handle({ ...deps, club: clubConfig(SITE_ORIGIN, new Date()) }, new Request(`http://localhost:${PORT}${req.url ?? "/"}`, { method, headers, ...body }), req.socket.remoteAddress ?? "");
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(PORT, "127.0.0.1", () => console.log(`fff-api (payment: ${manual ? "by hand" : "fake checkout"}, signups: ${manual ? (sheet ? "Google Sheets" : "in memory") : (process.env["REGISTRY"] ?? "in memory")}, outbox: ${pool ? `Postgres, ${draining ? "drained here" : "not drained here (DRAIN=on and RESEND_API_KEY to drain)"}` : "in memory"}, mail: ${RESEND_API_KEY ? "Resend" : "none"}, logs: ${otlp ? "stdout and OTLP" : "stdout"}) on http://localhost:${PORT}, for ${deps.club.siteOrigin}`));

// What the scheduled job does in production (hourly there); a drain that fails is logged and tried
// again. A database may be shared with the deployed service (Neon's production branch), so the local
// server drains it only when told to (DRAIN=on) and only through Resend: never mark another's mail as
// sent without sending it. An outbox in memory is this process's own, and is always drained.
const draining = !pool || (process.env["DRAIN"] === "on" && Boolean(RESEND_API_KEY));
const drain = (): void =>
  void drainMail(deps)
    .then(() => purgeMail(deps))
    .catch((error: unknown) => log("error", "mail.drain_failed", { error: error instanceof Error ? error.message : String(error) }));
const drainer = draining ? setInterval(drain, 60_000) : undefined;

// Ship what is still buffered and close the pool before the process goes.
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    clearInterval(drainer);
    void Promise.allSettled([otlp?.flush(), pool?.end()]).finally(() => process.exit(0));
  });
