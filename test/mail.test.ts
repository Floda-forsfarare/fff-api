/**
 * Mail: the outbox contract, the drain, the templates and the Resend adapter.
 *
 * The outbox contract runs against the in-memory outbox always, and against Postgres when
 * TEST_DATABASE_URL names a database it may empty (CI's service container, or a throwaway Neon
 * branch; never production). That run also applies the migrations to it.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

import pg from "pg";

import { memoryLimiter, memoryLogger, memoryMailer, memoryOutbox } from "../src/adapters/memory.ts";
import { postgresOutbox, verifyFull } from "../src/adapters/postgres.ts";
import { resendMailer } from "../src/adapters/resend.ts";
import type { Deps } from "../src/deps.ts";
import { DAILY_BUDGET, drainMail, MAX_ATTEMPTS, mailRetryDelayMs, purgeMail, queueThenSend, render } from "../src/mail.ts";
import type { SignupConfirmation } from "../src/mail.ts";
import { migrate } from "../src/migrate.ts";
import { LOGO } from "../src/mail-html.ts";
import { MailRefused } from "../src/ports.ts";
import type { MailOutbox, Mailer } from "../src/ports.ts";

/** A stand-in for the gym's booking calendar: the real address is a Worker secret, for members only. */
const BOOKING_URL = "https://booking.example/gym";

const CONFIRMATION: SignupConfirmation = {
  club: "Floda Forsfarare",
  season: 2027,
  lines: [{ label: "Medlemskap Familj (säsong 2027)", amountKr: 600 }, { label: "Gymaccess Nils Svensson (vuxen)", amountKr: 400 }],
  totalKr: 1000,
  swish: "123 001 91 90",
  bankgiro: "344-4718",
  reference: "FFF-EB66C623",
  payLaterBy: "2027-01-28",
  gym: true,
};

const queued = (to = "nils@example.se") => ({ id: randomUUID(), to, template: "signup-confirmation", payload: CONFIRMATION });

// ---------- The outbox contract ----------

const url = process.env["TEST_DATABASE_URL"];
const pool = url ? new pg.Pool({ connectionString: url, max: 4 }) : null;
after(() => pool?.end());

async function freshPostgres(): Promise<MailOutbox> {
  if (!pool) throw new Error("no TEST_DATABASE_URL");
  const client = await pool.connect();
  try {
    await migrate(client);
  } finally {
    client.release();
  }
  await pool.query("truncate email_outbox");
  return postgresOutbox(pool);
}

/** The tests' now, a minute ahead of this machine. A new row is due by any clock (the skew test below). */
const ahead = (): Date => new Date(Date.now() + 60_000);

const outboxes: [string, () => Promise<MailOutbox>][] = [["memory", async () => memoryOutbox()]];
if (pool) outboxes.push(["postgres", freshPostgres]);

for (const [name, fresh] of outboxes) {
  test(`${name}: a queued message is claimed once, leased, and given back by a retry`, async () => {
    const outbox = await fresh();
    const mail = queued();
    await outbox.enqueue(mail);
    const now = ahead();
    const lease = new Date(now.getTime() + 600_000);

    const [claimed] = await outbox.claim(now, 10, lease);
    assert.deepEqual(claimed, { ...mail, attempts: 1 });
    assert.deepEqual(await outbox.claim(now, 10, lease), [], "leased: not due again until the lease ends");
    assert.equal(await outbox.usedSince(new Date(0)), 1, "being sent counts against the day");
    assert.equal((await outbox.claim(new Date(lease.getTime() + 1), 10, new Date(lease.getTime() + 600_000))).length, 1, "a lease that ran out is taken again");

    await outbox.retry(mail.id, now, "Resend 500", true);
    assert.deepEqual((await outbox.claim(now, 10, lease)).map((m) => m.attempts), [3], "a counted retry keeps the attempt");
    await outbox.retry(mail.id, now, "Resend 429 daily_quota_exceeded", false);
    assert.deepEqual((await outbox.claim(now, 10, lease)).map((m) => m.attempts), [3], "a pause gives the attempt back");
  });

  test(`${name}: a new message is due at once, even by a clock a minute behind the database's`, async () => {
    const outbox = await fresh();
    const mail = queued();
    await outbox.enqueue(mail);
    const behind = new Date(Date.now() - 60_000);
    assert.deepEqual((await outbox.claim(behind, 10, new Date(behind.getTime() + 600_000))).map((m) => m.id), [mail.id]);
  });

  test(`${name}: two drains at once never take the same message`, async () => {
    const outbox = await fresh();
    const mails = Array.from({ length: 6 }, () => queued());
    for (const mail of mails) await outbox.enqueue(mail);
    const now = ahead();
    const lease = new Date(now.getTime() + 600_000);
    const [a, b] = await Promise.all([outbox.claim(now, 4, lease), outbox.claim(now, 4, lease)]);
    const ids = [...(a ?? []), ...(b ?? [])].map((m) => m.id);
    assert.equal(ids.length, 6);
    assert.equal(new Set(ids).size, 6, "no message in both");
  });

  test(`${name}: sent and failed are final, counted by the day, and purged when old`, async () => {
    const outbox = await fresh();
    const [one, two, three] = [queued(), queued(), queued()];
    for (const mail of [one, two, three]) await outbox.enqueue(mail);
    const now = ahead();
    await outbox.claim(now, 3, new Date(now.getTime() + 600_000));
    await outbox.sent(one.id, now);
    await outbox.failed(two.id, "Resend 422 validation_error");
    await outbox.sent(two.id, now);
    assert.equal(await outbox.usedSince(new Date(now.getTime() - 1000)), 2, "one sent today, one still being sent");
    assert.equal(await outbox.usedSince(new Date(now.getTime() + 1000)), 1, "sent before the day began: only the one in flight");

    await outbox.sent(three.id, now);
    assert.equal(await outbox.purge(new Date(now.getTime() - 3_600_000)), 0, "nothing settled an hour ago");
    assert.equal(await outbox.purge(new Date(now.getTime() + 60_000)), 3);
    assert.equal(await outbox.usedSince(new Date(0)), 0);
  });
}

if (pool) {
  test("postgres: migrations apply once, and a second run finds nothing to do", async () => {
    await freshPostgres();
    const client = await pool.connect();
    try {
      assert.deepEqual(await migrate(client), []);
      const { rows } = await client.query<{ name: string }>("select name from schema_migrations order by name");
      assert.ok(rows.some((row) => row.name === "0001_email_outbox.sql"));
    } finally {
      client.release();
    }
  });
}

test("Neon's sslmode=require is passed on as verify-full; other modes and other parameters stay", () => {
  const neon = "postgresql://u:p@ep-x-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require";
  assert.equal(verifyFull(neon), "postgresql://u:p@ep-x-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=verify-full&channel_binding=require");
  assert.equal(verifyFull("postgres://u:p@h/db?channel_binding=require&sslmode=prefer"), "postgres://u:p@h/db?channel_binding=require&sslmode=verify-full");
  for (const unchanged of ["postgres://postgres:postgres@localhost:5432/postgres", "postgres://u:p@h/db?sslmode=disable", "postgres://u:p@h/db?sslmode=verify-full", "postgres://u:p@h/db?sslmode=requires", "postgres://u:p@h/db?uselibpqcompat=true&sslmode=require"]) {
    assert.equal(verifyFull(unchanged), unchanged);
  }
});

// ---------- The drain ----------

function drainWorld(mailer: Mailer, at = "2026-11-24T12:00:00Z") {
  const outbox = memoryOutbox();
  const alerts: string[] = [];
  const logger = memoryLogger();
  const clock = { now: new Date(at) };
  const deps = {
    outbox,
    mailer,
    alert: async (subject: string, detail: string) => void alerts.push(`${subject}: ${detail}`),
    log: logger.log,
    now: () => clock.now,
    limiter: memoryLimiter(1),
  } as unknown as Deps;
  return { deps, outbox, alerts, logs: logger.lines, clock };
}

test("the drain gives the gym's code and booking calendar the Worker has when it sends, to a signup with gym", async () => {
  const mailer = memoryMailer();
  const w = drainWorld(mailer);
  await w.outbox.enqueue(queued());
  await drainMail({ ...w.deps, gymCode: "1234", gymBookingUrl: BOOKING_URL });
  assert.ok(mailer.sent[0]?.text.includes("Gymmet i klubbhuset har ett eget kodlås. Koden är 1234."), mailer.sent[0]?.text);
  assert.ok(mailer.sent[0]?.text.includes(`bokas i gymmets bokningskalender: ${BOOKING_URL}`), mailer.sent[0]?.text);
});

test("the drain sends what is due, once, with the outbox id as the idempotency key", async () => {
  const mailer = memoryMailer();
  const w = drainWorld(mailer);
  const mail = queued();
  await w.outbox.enqueue(mail);
  assert.deepEqual(await drainMail(w.deps), { sent: 1, retried: 0, failed: 0, paused: false });
  assert.deepEqual(await drainMail(w.deps), { sent: 0, retried: 0, failed: 0, paused: false }, "sent once");
  assert.equal(mailer.sent[0]?.idempotencyKey, `email_outbox/${mail.id}`);
  assert.equal(mailer.sent[0]?.subject, "Din anmälan till Floda Forsfarare 2027");
  assert.ok(mailer.sent[0]?.html?.includes("Tack för din anmälan!"), "the HTML version goes along");
  assert.ok(!mailer.sent[0]?.text.includes("Koden är"), "a Worker without the gym's code sends none");
  assert.deepEqual(mailer.sent[0]?.inline, [LOGO]);
  assert.equal(w.outbox.rows.get(mail.id)?.status, "sent");
});

test("an invocation sends what it queued, and one that queued nothing leaves the outbox alone", async () => {
  const mailer = memoryMailer();
  const w = drainWorld(mailer);
  const untouched: MailOutbox = {
    ...w.outbox,
    claim: () => assert.fail("drained although nothing was queued"),
    usedSince: () => assert.fail("drained although nothing was queued"),
  };
  assert.equal(await queueThenSend(untouched).sendQueued({ ...w.deps, outbox: untouched }), null);

  const queue = queueThenSend(w.outbox);
  const mail = queued();
  await queue.outbox.enqueue(mail);
  assert.deepEqual(await queue.sendQueued({ ...w.deps, outbox: queue.outbox }), { sent: 1, retried: 0, failed: 0, paused: false });
  assert.equal(mailer.sent[0]?.idempotencyKey, `email_outbox/${mail.id}`);
});

test("a failing provider is retried with backoff, and given up after the last attempt", async () => {
  let calls = 0;
  const w = drainWorld({ send: async () => { calls++; throw new Error("Resend 503"); } });
  const mail = queued();
  await w.outbox.enqueue(mail);
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    await drainMail(w.deps);
    const row = w.outbox.rows.get(mail.id);
    if (attempt < MAX_ATTEMPTS) {
      assert.equal(row?.status, "pending");
      assert.equal(row?.nextAttemptAt.getTime(), w.clock.now.getTime() + mailRetryDelayMs(attempt), `attempt ${attempt} waits ${mailRetryDelayMs(attempt)} ms`);
      w.clock.now = row?.nextAttemptAt ?? w.clock.now;
    }
  }
  assert.equal(calls, MAX_ATTEMPTS);
  assert.deepEqual([w.outbox.rows.get(mail.id)?.status, w.outbox.rows.get(mail.id)?.lastError], ["failed", "Resend 503"]);
  assert.match(w.alerts.join(), new RegExp(`A mail could not be sent: Outbox ${mail.id} \\(signup-confirmation\\) failed after ${MAX_ATTEMPTS} attempts: Resend 503`));
  assert.deepEqual([1, 2, 3, 8, 20].map(mailRetryDelayMs), [60_000, 120_000, 240_000, 7_680_000, 21_600_000]);
});

test("a message the provider will never take fails at once, and its error is scrubbed", async () => {
  const w = drainWorld({ send: async () => { throw new MailRefused("Resend 422 validation_error for nils@example.se"); } });
  const mail = queued();
  await w.outbox.enqueue(mail);
  assert.deepEqual(await drainMail(w.deps), { sent: 0, retried: 0, failed: 1, paused: false });
  assert.equal(w.outbox.rows.get(mail.id)?.lastError, "Resend 422 validation_error for [email]");
  assert.ok(!w.alerts.join().includes("nils@example.se"));
});

test("a quota pause holds the whole batch until the provider's new day, without using attempts", async () => {
  const tomorrow = new Date("2026-11-25T00:00:00Z");
  const w = drainWorld({ send: async () => { throw new MailRefused("Resend 429 daily_quota_exceeded", tomorrow); } });
  for (let i = 0; i < 3; i++) await w.outbox.enqueue(queued());
  assert.deepEqual(await drainMail(w.deps), { sent: 0, retried: 3, failed: 0, paused: true });
  for (const row of w.outbox.rows.values()) assert.deepEqual([row.status, row.attempts, row.nextAttemptAt.toISOString()], ["pending", 0, tomorrow.toISOString()]);
  assert.match(w.logs.join("\n"), /"level":"warn","event":"mail.paused"/, "a quota passes by itself: no alert");
});

test("a pause that needs a person (a sender domain not verified) is logged as an error", async () => {
  const later = new Date("2026-11-24T13:00:00Z");
  const w = drainWorld({ send: async () => { throw new MailRefused("Resend 403 validation_error", later); } });
  await w.outbox.enqueue(queued());
  assert.deepEqual(await drainMail(w.deps), { sent: 0, retried: 1, failed: 0, paused: true });
  assert.match(w.logs.join("\n"), /"level":"error","event":"mail.paused","until":"2026-11-24T13:00:00.000Z"/);
});

test("the rate limit counts within its window, per key, and starts again after it", async () => {
  let at = 0;
  const limiter = memoryLimiter(2, 600_000, () => at);
  assert.deepEqual([await limiter.consume("ip"), await limiter.consume("ip"), await limiter.consume("ip")], [true, true, false]);
  assert.equal(await limiter.consume("other"), true, "per key");
  at = 600_000;
  assert.equal(await limiter.consume("ip"), true, "a new window");
});

test("the drain stops short of the daily quota, counted from midnight UTC", async () => {
  const mailer = memoryMailer();
  const w = drainWorld(mailer, "2026-11-24T23:30:00Z");
  // Sent earlier the same UTC day, close to the budget.
  for (let i = 0; i < DAILY_BUDGET - 2; i++) {
    const mail = queued();
    await w.outbox.enqueue(mail);
    await w.outbox.claim(w.clock.now, 1, w.clock.now);
    await w.outbox.sent(mail.id, new Date("2026-11-24T08:00:00Z"));
  }
  for (let i = 0; i < 5; i++) await w.outbox.enqueue(queued());
  assert.deepEqual(await drainMail(w.deps), { sent: 2, retried: 0, failed: 0, paused: false });
  assert.deepEqual(await drainMail(w.deps), { sent: 0, retried: 0, failed: 0, paused: true });
  assert.match(w.logs.join("\n"), /"event":"mail.daily_budget_used"/);

  w.clock.now = new Date("2026-11-25T00:01:00Z");
  assert.equal((await drainMail(w.deps)).sent, 3, "a new UTC day, room again");
  assert.equal(mailer.sent.length, 5);
});

test("settled mail older than a month is purged; pending mail stays", async () => {
  const w = drainWorld(memoryMailer(), "2027-01-01T00:00:00Z");
  const [old, waiting] = [queued(), queued()];
  await w.outbox.enqueue(old);
  await w.outbox.claim(new Date(0), 1, new Date(0));
  await w.outbox.sent(old.id, new Date("2026-11-01T00:00:00Z"));
  await w.outbox.enqueue(waiting);
  assert.equal(await purgeMail(w.deps), 1);
  assert.deepEqual([...w.outbox.rows.keys()], [waiting.id]);
});

// ---------- Templates ----------

test("a confirmation says what to pay, where and by when; a receipt what was paid", () => {
  const confirmation = render("signup-confirmation", CONFIRMATION);
  assert.equal(confirmation.subject, "Din anmälan till Floda Forsfarare 2027");
  const payment =
    "Tack för din anmälan till Floda Forsfarare!\n\nMedlemskap Familj (säsong 2027): 600 kr\nGymaccess Nils Svensson (vuxen): 400 kr\n\nSumma: 1000 kr\n\n" +
    "Swish: 123 001 91 90\nBankgiro: 344-4718\nAnge referens: FFF-EB66C623\n\nBetala senast 28 januari.\n\n";
  const guide =
    "Så kommer du in i klubbhuset\n\n" +
    "Klubbhuset öppnas med appen Parakey. Nyckeln kommer till e-postadressen som angavs för var och en i anmälan, och till din för den som är under 18 utan egen adress.\n" +
    "Är du ny i Parakey:\n" +
    "1. Vänta på inbjudan från Parakey. Den kommer i ett eget mejl. Du kan inte skapa ett konto själv.\n" +
    "2. Öppna inbjudan i telefonen och ladda ner appen via länken i den (gratis i App Store och Google Play). Då är du inloggad direkt.\n" +
    "3. Vid dörren: öppna appen och tryck på låsets namn. Grönt betyder att dörren är öppen. Gult betyder att du ska gå närmare och försöka igen.\n\n" +
    "Har du redan Parakey kommer ingen inbjudan: nyckeln dyker upp i appen.\n" +
    "Nyckeln gäller till och med 31 december 2027.\n";
  const booking = `Gympass på högst en och en halv timme bokas i gymmets bokningskalender: ${BOOKING_URL}\n`;
  const gym = "Gymmet i klubbhuset har ett eget kodlås. Koden och löpande information om gymmet kommer i gymmets Messenger-grupp.\n";
  const noInvitation = "Kommer ingen inbjudan, eller syns ingen nyckel i appen? Svara på det här mejlet.\n\n";
  const closing = "Har du frågor? Svara på det här mejlet.";
  assert.equal(confirmation.text, payment + guide + gym + noInvitation + closing);
  assert.equal(render("signup-confirmation", { ...CONFIRMATION, gym: false }).text, payment + guide + noInvitation + closing, "the key for everyone; the gym's code lock only with gym");
  const coded = "Gymmet i klubbhuset har ett eget kodlås. Koden är 1234. Löpande information om gymmet kommer i gymmets Messenger-grupp.\n";
  assert.equal(render("signup-confirmation", CONFIRMATION, "1234").text, payment + guide + coded + noInvitation + closing, "with the Worker's code, the mail gives it");
  assert.equal(render("signup-confirmation", CONFIRMATION, "1234", BOOKING_URL).text, payment + guide + coded + booking + noInvitation + closing, "with the Worker's calendar, the mail gives it");
  assert.equal(render("signup-confirmation", { ...CONFIRMATION, gym: false }, "1234", BOOKING_URL).text, payment + guide + noInvitation + closing, "no gym, no calendar either");
  assert.ok(render("signup-confirmation", CONFIRMATION, "1234").html.includes("Koden är 1234."), "and so does its HTML");
  assert.equal(render("signup-confirmation", { ...CONFIRMATION, gym: false }, "1234").text, payment + guide + noInvitation + closing, "no gym, no code, whatever the Worker has");
  const { gym: _, ...queuedBefore } = CONFIRMATION;
  assert.equal(render("signup-confirmation", queuedBefore).text, payment + closing, "queued before keys went to everyone: sent as it was written");
  assert.throws(() => render("signup-confirmation", { ...CONFIRMATION, gym: "yes" }), /payload.gym is malformed/);
  assert.match(render("signup-confirmation", { ...CONFIRMATION, payLaterBy: null }).text, /Betala så snart du kan: medlemskapet gäller när betalningen har kommit in\./);

  const receipt = render("payment-receipt", { club: "Floda Forsfarare", season: 2026, lines: [{ label: "Medlemskap Vuxen (säsong 2026)", amountKr: 450 }], totalKr: 450 });
  assert.equal(receipt.subject, "Kvitto: medlemskap i Floda Forsfarare 2026");
  assert.match(receipt.text, /Medlemskap Vuxen \(säsong 2026\): 450 kr\n\nSumma: 450 kr/);
  assert.ok(!receipt.text.includes("klubbhuset"), "queued before keys went to everyone: sent as it was written");
  const keyed = render("payment-receipt", { club: "Floda Forsfarare", season: 2027, lines: [{ label: "Medlemskap Vuxen (säsong 2027)", amountKr: 450 }], totalKr: 450, gym: true });
  assert.equal(keyed.text, "Tack för din betalning och välkommen till Floda Forsfarare!\n\nMedlemskap Vuxen (säsong 2027): 450 kr\n\nSumma: 450 kr\n\n" + guide + gym + noInvitation + closing, "the same guide as the confirmation, then the usual closing");
  assert.ok(keyed.html.includes(">Så kommer du in i klubbhuset</h2>"));
  assert.equal(
    render("payment-receipt", { club: "Floda Forsfarare", season: 2027, lines: [{ label: "Medlemskap Vuxen (säsong 2027)", amountKr: 450 }], totalKr: 450, gym: true }, "1234", BOOKING_URL).text,
    "Tack för din betalning och välkommen till Floda Forsfarare!\n\nMedlemskap Vuxen (säsong 2027): 450 kr\n\nSumma: 450 kr\n\n" + guide + coded + booking + noInvitation + closing,
    "the receipt gives the code and the calendar the same way",
  );
  assert.throws(() => render("payment-receipt", { club: "Floda Forsfarare", season: 2027, lines: [], totalKr: 0, gym: "yes" }), /payload.gym is malformed/);
});

test("each mail also comes as HTML in the site's colours, with the logo inside and every name escaped", () => {
  const hostile = { ...CONFIRMATION, lines: [{ label: "Gymaccess <script>alert(1)</script> & \"Olle\"", amountKr: 400 }], totalKr: 400 };
  const mail = render("signup-confirmation", hostile);
  assert.ok(mail.html.startsWith("<!doctype html>"));
  assert.ok(mail.html.includes("Gymaccess &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;Olle&quot;"), "a name in a line is text, never markup");
  assert.ok(!mail.html.includes("<script>"));
  for (const part of ["Tack för din anmälan!", "400&nbsp;kr", "123 001 91 90", "344-4718", "FFF-EB66C623", "Betala senast 28 januari.", 'src="cid:logo"', "#9e3b2b"]) assert.ok(mail.html.includes(part), part);
  for (const part of [">Så kommer du in i klubbhuset</h2>", "<ol ", "<li style=\"margin:0 0 6px;\">Vänta på inbjudan från Parakey.", "Nyckeln gäller till och med 31 december 2027.", "gymmets Messenger-grupp"]) assert.ok(mail.html.includes(part), part);
  assert.ok(render("signup-confirmation", hostile, undefined, BOOKING_URL).html.includes(`bokningskalender: <a href="${BOOKING_URL}" style="color:#`), "the booking calendar is a link in the HTML");
  assert.ok(!mail.html.includes("bokningskalender"), "and only when the Worker has one");
  assert.ok(!render("signup-confirmation", { ...CONFIRMATION, gym: false }, undefined, BOOKING_URL).html.includes("bokningskalender"), "and only with gym");
  const { gym: _, ...queuedBefore } = CONFIRMATION;
  assert.ok(!render("signup-confirmation", queuedBefore).html.includes("klubbhuset"), "no guide in a mail queued before it existed");
  assert.deepEqual(mail.inline, [LOGO]);
  assert.deepEqual(render("signup-confirmation", hostile), mail, "the same payload gives the same request, so a retry matches its idempotency key");

  const receipt = render("payment-receipt", { club: "Floda Forsfarare", season: 2026, lines: [{ label: "Medlemskap Vuxen (säsong 2026)", amountKr: 450 }], totalKr: 450 });
  assert.ok(receipt.html.includes("Tack för din betalning!") && !receipt.html.includes("Så betalar du"), "a receipt has no payment box");

  const png = Buffer.from(LOGO.base64, "base64");
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "the logo is a PNG");
  assert.ok(png.length < 40_000, "the logo stays small");
});

test("an unknown template or a payload that does not fit fails the message for good", () => {
  assert.throws(() => render("newsletter", CONFIRMATION), (error: Error) => error instanceof MailRefused && error.retryAt === null);
  assert.throws(() => render("signup-confirmation", { ...CONFIRMATION, totalKr: "1000" }), /payload.totalKr is malformed/);
  assert.throws(() => render("signup-confirmation", { ...CONFIRMATION, lines: [{ label: "x" }] }), /payload.lines is malformed/);
  assert.throws(() => render("signup-confirmation", null), MailRefused);
});

// ---------- Resend ----------

function fakeResend(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

const MAIL = { to: "nils@example.se", subject: "Din anmälan", text: "Tack!", idempotencyKey: "email_outbox/0d3c" };
const CONFIG = { apiKey: "re_test", from: "Floda Forsfarare <noreply@flodaforsfarare.se>", replyTo: "info@flodaforsfarare.se", now: () => new Date("2026-11-24T15:00:00Z") };

test("Resend: one call per message, with the key, the idempotency key, the sender and reply-to", async () => {
  const resend = fakeResend(200, { id: "49a3999c" });
  await resendMailer({ ...CONFIG, fetch: resend.fetch }).send(MAIL);
  const [call] = resend.calls;
  assert.equal(call?.url, "https://api.resend.com/emails");
  assert.deepEqual(call?.init.headers, { Authorization: "Bearer re_test", "Content-Type": "application/json", "Idempotency-Key": "email_outbox/0d3c" });
  assert.deepEqual(JSON.parse(String(call?.init.body)), {
    from: "Floda Forsfarare <noreply@flodaforsfarare.se>",
    to: ["nils@example.se"],
    subject: "Din anmälan",
    text: "Tack!",
    reply_to: "info@flodaforsfarare.se",
  });
});

test("Resend: the HTML goes along with the logo as an inline attachment", async () => {
  const resend = fakeResend(200, { id: "49a3999c" });
  await resendMailer({ ...CONFIG, fetch: resend.fetch }).send({ ...MAIL, html: "<p>Tack!</p>", inline: [LOGO] });
  const body = JSON.parse(String(resend.calls[0]?.init.body)) as Record<string, unknown>;
  assert.equal(body["html"], "<p>Tack!</p>");
  assert.equal(body["text"], "Tack!", "the text version is still sent");
  assert.deepEqual(body["attachments"], [{ content: LOGO.base64, filename: "floda-forsfarare.png", content_id: "logo", content_type: "image/png" }]);
});

test("Resend: a quota pauses until it resets, a bad message fails for good, the rest is worth a retry", async () => {
  const outcome = async (status: number, name: string): Promise<unknown> => {
    try {
      await resendMailer({ ...CONFIG, fetch: fakeResend(status, { statusCode: status, name, message: "about nils@example.se" }).fetch }).send(MAIL);
      return "sent";
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return [error instanceof MailRefused ? (error.retryAt ? `pause until ${error.retryAt.toISOString()}` : "refused") : "retry", error.message];
    }
  };
  assert.deepEqual(await outcome(429, "daily_quota_exceeded"), ["pause until 2026-11-25T00:00:00.000Z", "Resend 429 daily_quota_exceeded"]);
  assert.deepEqual(await outcome(429, "monthly_quota_exceeded"), ["pause until 2026-11-25T15:00:00.000Z", "Resend 429 monthly_quota_exceeded"]);
  assert.deepEqual(await outcome(422, "validation_error"), ["refused", "Resend 422 validation_error"]);
  assert.deepEqual(await outcome(409, "invalid_idempotent_request"), ["refused", "Resend 409 invalid_idempotent_request"]);
  assert.deepEqual(await outcome(409, "concurrent_idempotent_requests"), ["retry", "Resend 409 concurrent_idempotent_requests"]);
  assert.deepEqual(await outcome(429, "rate_limit_exceeded"), ["pause until 2026-11-24T15:01:00.000Z", "Resend 429 rate_limit_exceeded"], "a minute when Resend does not say");
  assert.deepEqual(await outcome(403, "validation_error"), ["pause until 2026-11-24T16:00:00.000Z", "Resend 403 validation_error"], "a domain not verified yet: wait for a person, give nothing up");
  assert.deepEqual(await outcome(401, "missing_api_key"), ["pause until 2026-11-24T16:00:00.000Z", "Resend 401 missing_api_key"]);
  assert.deepEqual(await outcome(500, "internal_server_error"), ["retry", "Resend 500 internal_server_error"]);
});
