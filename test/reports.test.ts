import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { after, test } from "node:test";

import pg from "pg";

import { memoryCaptcha, memoryFaultReports, memoryReportSheet, memoryLimiter, memoryLogger, memoryMailer, memoryOutbox, memoryPayments, memoryDoor, memoryRegistry, memoryPhotos } from "../src/adapters/memory.ts";
import { idrottsarenanPending } from "../src/adapters/idrottsarenan.ts";
import { pooled, postgresFaultReports } from "../src/adapters/postgres.ts";
import { REPORT_SHEET_COLUMNS, reportRowOf, sheetsFaultReports } from "../src/adapters/sheets.ts";
import { turnstile } from "../src/adapters/turnstile.ts";
import { clubConfig } from "../src/club.ts";
import type { Deps, FaultReportDeps } from "../src/deps.ts";
import { reportChores, MAX_PHOTO_BYTES, photoType, reportReferenceOf, shownReports } from "../src/reports.ts";
import { handle } from "../src/http.ts";
import { reportParts } from "../src/worker.ts";
import { render } from "../src/mail.ts";
import { migrate } from "../src/migrate.ts";
import { aesGcmSealer } from "../src/pnr.ts";
import type { FaultReport, FaultReportRow, FaultReports } from "../src/ports.ts";

// ---------- Fixtures ----------

const WWW = "https://www.flodaforsfarare.se";
const DEV = "https://flodaforsfarare-site-dev.flodaforsfarare.workers.dev";
const BOARD = "info@flodaforsfarare.se";
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 26, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0]);

function world(over: { readonly at?: string; readonly limit?: number; readonly reports?: boolean } = {}) {
  const clock = { now: new Date(over.at ?? "2026-12-17T12:00:00Z") };
  const store = memoryFaultReports();
  const sheet = memoryReportSheet();
  const photos = memoryPhotos();
  const captcha = memoryCaptcha();
  const outbox = memoryOutbox();
  const logger = memoryLogger();
  const alerts: string[] = [];
  let ids = 0;
  const reports: FaultReportDeps = { store, sheet, photos, captcha, origins: [WWW, DEV], notify: BOARD };
  const deps: Deps = {
    // The signup form's site is the dev site during the test period; the reports' page is on both.
    club: clubConfig(DEV, clock.now),
    manual: null,
    payments: memoryPayments(),
    door: memoryDoor(),
    registry: memoryRegistry(),
    federation: idrottsarenanPending,
    outbox,
    mailer: memoryMailer(),
    sealer: aesGcmSealer(randomBytes(32)),
    limiter: memoryLimiter(over.limit ?? 100),
    now: () => clock.now,
    newId: () => `id-${++ids}`,
    log: logger.log,
    alert: async (subject, detail) => void alerts.push(`${subject}: ${detail}`),
    ...(over.reports === false ? {} : { faultReports: reports }),
  };
  const call = (method: string, path: string, init: RequestInit = {}): Promise<Response> => handle(deps, new Request(`https://api.example${path}`, { ...init, method }), "203.0.113.7");
  /** The form as a browser sends it: multipart, with its length. */
  const send = async (fields: Record<string, string>, files: readonly File[] = [], headers: Record<string, string> = { origin: WWW }): Promise<Response> => {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    for (const file of files) form.append("photos", file);
    const encoded = new Request("https://api.example/", { method: "POST", body: form });
    const body = await encoded.arrayBuffer();
    return call("POST", "/api/reports", { headers: { "content-type": encoded.headers.get("content-type") ?? "", "content-length": String(body.byteLength), ...headers }, body });
  };
  return { deps, reports, store, sheet, photos, captcha, outbox, alerts, logs: logger.lines, clock, call, send };
}

const REPORT = { what: "Lampan i gymmet är trasig", description: "Den blinkar och slocknar.\nTaklampan vid löpbandet.", name: "Nils Svensson", email: "nils@example.se", "cf-turnstile-response": "token-1" };
const photo = (bytes: Uint8Array, name = "bild.jpg"): File => new File([bytes], name, { type: "image/jpeg" });
const errorsOf = async (response: Response): Promise<string[]> => ((await response.json()) as { errors: string[] }).errors;
const row = (over: Partial<FaultReportRow>): FaultReportRow => ({ reference: "FEL-1", what: "Fel", description: "", reportedOn: "2026-12-01", status: "Ny", listed: true, ...over });

// ---------- Sending a report ----------

test("a fault report is kept, mailed to the board and written to the spreadsheet, its photos stored", async () => {
  const w = world();
  const response = await w.send(REPORT, [photo(JPEG), photo(PNG, "b.png")]);
  assert.equal(response.status, 201);
  const reference = reportReferenceOf("id-1");
  assert.deepEqual(await response.json(), { reference });
  assert.match(reference, /^FEL-[0-9A-F]{8}$/);

  const kept = w.store.rows.get("id-1");
  assert.deepEqual(
    { ...kept, createdAt: kept?.createdAt.toISOString(), inSheetAt: kept?.inSheetAt?.toISOString() },
    {
      id: "id-1", reference, what: "Lampan i gymmet är trasig", description: "Den blinkar och slocknar.\nTaklampan vid löpbandet.",
      photoUrls: ["https://api.example/api/reports/photos/id-2", "https://api.example/api/reports/photos/id-3"],
      name: "Nils Svensson", email: "nils@example.se", listed: true, createdAt: "2026-12-17T12:00:00.000Z", inSheetAt: "2026-12-17T12:00:00.000Z",
    },
    "the copy as sent, and marked as written to the spreadsheet",
  );
  assert.deepEqual([...w.photos.stored.entries()].map(([key, p]) => [key, p.contentType, p.body.length]), [["id-2", "image/jpeg", JPEG.length], ["id-3", "image/png", PNG.length]], "typed by their bytes");

  const mails = [...w.outbox.rows.values()];
  assert.deepEqual(mails.map((m) => [m.to, m.template]), [[BOARD, "fault-report"]]);
  assert.deepEqual(mails[0]?.payload, { reference, what: "Lampan i gymmet är trasig", description: "Den blinkar och slocknar.\nTaklampan vid löpbandet.", photoUrls: kept?.photoUrls, name: "Nils Svensson", email: "nils@example.se", listed: true });
  assert.deepEqual(w.sheet.appended.map((r) => r.reference), [reference]);
  assert.deepEqual(w.captcha.asked, ["token-1@203.0.113.7"], "the robot check gets the token and the client's address");
  assert.equal(response.headers.get("access-control-allow-origin"), WWW);
  assert.ok(!w.logs.join("\n").includes("Nils") && !w.logs.join("\n").includes("nils@"), "no name or address in the logs");
});

test("a photo is served from its own address only, as the image it is, and nothing else is", async () => {
  const w = world();
  await w.send(REPORT, [photo(WEBP, "c.webp")]);
  const served = await w.call("GET", "/api/reports/photos/id-2");
  assert.equal(served.status, 200);
  assert.deepEqual(new Uint8Array(await served.arrayBuffer()), WEBP);
  assert.equal(served.headers.get("content-type"), "image/webp");
  assert.equal(served.headers.get("x-content-type-options"), "nosniff");
  assert.equal(served.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  for (const path of ["/api/reports/photos/id-9", "/api/reports/photos/..%2Fid-2", "/api/reports/photos/"]) assert.equal((await w.call("GET", path)).status, 404, path);
  await w.photos.put("planted", new Blob(["<script>"]), "text/html");
  assert.equal((await w.call("GET", "/api/reports/photos/planted")).status, 404, "only an image type is served");
});

test("a report the form cannot take says why, and nothing is kept, checked or sent", async () => {
  const cases: [Record<string, string>, File[], string][] = [
    [{ ...REPORT, what: "" }, [], "Skriv vad som behöver åtgärdas."],
    [{ ...REPORT, what: "   " }, [], "Skriv vad som behöver åtgärdas."],
    [{ ...REPORT, what: "Rad ett\nRad två" }, [], "Skriv vad som behöver åtgärdas på en rad, med högst 120 tecken."],
    [{ ...REPORT, what: "x".repeat(121) }, [], "Skriv vad som behöver åtgärdas på en rad, med högst 120 tecken."],
    [{ ...REPORT, description: "x".repeat(2001) }, [], "Beskrivningen får vara högst 2000 tecken."],
    [{ ...REPORT, email: "nils@" }, [], "Kontrollera e-postadressen, eller lämna den tom."],
    [{ ...REPORT, name: "x".repeat(101) }, [], "Namnet får vara högst 100 tecken."],
    [REPORT, [photo(JPEG), photo(JPEG), photo(JPEG), photo(JPEG)], "Bifoga högst 3 bilder."],
    [REPORT, [photo(new Uint8Array(MAX_PHOTO_BYTES + 1))], "En bild får vara högst 10 MB."],
  ];
  for (const [fields, files, error] of cases) {
    const w = world();
    const response = await w.send(fields, files);
    assert.equal(response.status, 400, error);
    assert.deepEqual(await errorsOf(response), [error]);
    assert.equal(w.store.rows.size + w.outbox.rows.size + w.photos.stored.size + w.sheet.appended.length + w.captcha.asked.length, 0, error);
  }
});

test("what needs doing is all a report asks for: with nothing else it goes, the rest left empty", async () => {
  const w = world();
  assert.equal((await w.send({ what: "Handtaget på en kökslåda har lossnat", "cf-turnstile-response": "token-1" })).status, 201);
  const kept = w.store.rows.get("id-1");
  assert.deepEqual([kept?.what, kept?.description, kept?.name, kept?.email, kept?.photoUrls], ["Handtaget på en kökslåda har lossnat", "", null, null, []]);
  assert.equal((await w.send({ ...REPORT, name: " ", email: "", description: "" })).status, 201, "blank optional fields are empty, not errors");
});

test("a file that is not a JPEG, PNG or WebP is refused before the robot check, and nothing is kept", async () => {
  const w = world();
  const response = await w.send(REPORT, [photo(JPEG), new File([GIF], "a.jpg", { type: "image/jpeg" })]);
  assert.equal(response.status, 400);
  assert.deepEqual(await errorsOf(response), ["Bilderna kan vara JPEG, PNG eller WebP."]);
  assert.equal(w.store.rows.size + w.outbox.rows.size + w.photos.stored.size + w.captcha.asked.length, 0, "the token is still good for the next try");
});

test("a report that fails the robot check is refused, and nothing is kept", async () => {
  const w = world();
  for (const token of ["fail", ""]) {
    const response = await w.send({ ...REPORT, "cf-turnstile-response": token }, [photo(JPEG)]);
    assert.equal(response.status, 403);
    assert.deepEqual(await errorsOf(response), ["Robotkontrollen gick inte igenom. Ladda om sidan och försök igen."]);
  }
  assert.equal(w.store.rows.size + w.outbox.rows.size + w.photos.stored.size, 0);
});

test("reports are rate limited per client, apart from signups, before the form is read", async () => {
  const w = world({ limit: 1 });
  assert.equal((await w.send(REPORT)).status, 201);
  const second = await w.send(REPORT);
  assert.equal(second.status, 429);
  assert.deepEqual(await errorsOf(second), ["För många försök. Vänta en minut och försök igen."]);
  const unread = await w.call("POST", "/api/reports", { headers: { origin: WWW, "content-type": "multipart/form-data; boundary=x", "content-length": "5" }, body: "hello" });
  assert.equal(unread.status, 429, "a form that cannot be read is not read: the limit answers first");
  assert.ok(await w.deps.limiter.consume("203.0.113.7"), "the signup form's count for the address is its own");
});

test("a form without its length, or larger than three photos and the fields, is not read", async () => {
  const w = world();
  const plain = await w.call("POST", "/api/reports", { headers: { origin: WWW, "content-type": "multipart/form-data; boundary=x" }, body: new ReadableStream({ start: (c) => c.close() }), ...({ duplex: "half" } as object) });
  assert.equal(plain.status, 411);
  for (const length of ["abc", "-5", ""]) {
    const odd = await w.call("POST", "/api/reports", { headers: { origin: WWW, "content-type": "multipart/form-data; boundary=x", "content-length": length }, body: "x" });
    assert.equal(odd.status, 411, `content-length ${JSON.stringify(length)}`);
  }
  const big = await w.call("POST", "/api/reports", { headers: { origin: WWW, "content-type": "multipart/form-data; boundary=x", "content-length": String(3 * MAX_PHOTO_BYTES + 64 * 1024 + 1) }, body: "x" });
  assert.equal(big.status, 413);
  const garbled = await w.call("POST", "/api/reports", { headers: { origin: WWW, "content-type": "multipart/form-data; boundary=x", "content-length": "5" }, body: "hello" });
  assert.equal(garbled.status, 400);
  assert.equal(w.captcha.asked.length, 0);
});

test("a spreadsheet that does not answer leaves the report kept and mailed, and the cron writes it later", async () => {
  const w = world();
  w.sheet.fail = true;
  const response = await w.send(REPORT);
  assert.equal(response.status, 201, "the reporter is not told to send it again");
  assert.equal(w.outbox.rows.size, 1);
  assert.equal((await w.store.notInSheet(10)).length, 1);
  assert.ok(w.logs.some((l) => l.includes("reports.sheet_deferred")));

  // A run right after: the report may still be in its own append, so it waits for the next run.
  w.sheet.fail = false;
  w.clock.now = new Date("2026-12-17T12:00:30Z");
  assert.deepEqual(await reportChores(w.deps, w.reports), { written: 0, unwritten: 0, forgotten: 0 });
  w.sheet.fail = true;

  // An hour on, Google still down: logged, and nobody alerted yet.
  w.clock.now = new Date("2026-12-17T13:00:00Z");
  assert.deepEqual(await reportChores(w.deps, w.reports), { written: 0, unwritten: 1, forgotten: 0 });
  assert.deepEqual(w.alerts, []);
  // The first run after it is a day old tells a person, however late that run starts, and only once.
  w.clock.now = new Date("2026-12-18T11:59:59Z");
  await reportChores(w.deps, w.reports);
  assert.deepEqual(w.alerts, [], "not yet a day");
  w.clock.now = new Date("2026-12-18T13:00:02Z");
  await reportChores(w.deps, w.reports);
  w.clock.now = new Date("2026-12-18T14:00:00Z");
  await reportChores(w.deps, w.reports);
  assert.equal(w.alerts.length, 1);
  assert.match(w.alerts[0] ?? "", /^A fault report is not in the spreadsheet: FEL-/);

  w.sheet.fail = false;
  assert.deepEqual(await reportChores(w.deps, w.reports), { written: 1, unwritten: 0, forgotten: 0 });
  assert.deepEqual(await w.store.notInSheet(10), []);
  assert.equal(w.sheet.appended.length, 1);
});

test("the cron clears a reporter's name and email after 360 days, short of the promised year, and keeps the report", async () => {
  const w = world();
  await w.send(REPORT);
  w.clock.now = new Date("2027-12-12T11:00:00Z");
  assert.equal((await reportChores(w.deps, w.reports)).forgotten, 0, "not yet 360 days");
  w.clock.now = new Date("2027-12-12T13:00:00Z");
  assert.equal((await reportChores(w.deps, w.reports)).forgotten, 1);
  const kept = w.store.rows.get("id-1");
  assert.deepEqual([kept?.name, kept?.email, kept?.what], [null, null, "Lampan i gymmet är trasig"]);
  assert.equal((await reportChores(w.deps, w.reports)).forgotten, 0, "cleared once");
});

test("a report whose reporter does not want it listed reaches the board as any other, and never the page", async () => {
  const w = world();
  // Google down at first: the choice must survive until the cron writes the row from the database.
  w.sheet.fail = true;
  assert.equal((await w.send({ ...REPORT, listed: "no" })).status, 201);
  w.sheet.fail = false;
  w.clock.now = new Date("2026-12-17T13:00:00Z");
  assert.equal((await reportChores(w.deps, w.reports)).written, 1);
  assert.equal(w.store.rows.get("id-1")?.listed, false);
  assert.deepEqual(w.sheet.appended.map((r) => r.listed), [false]);
  assert.deepEqual([...w.outbox.rows.values()].map((m) => (m.payload as { listed: unknown }).listed), [false]);

  // A form that says yes, and one from before the choice, which says nothing.
  assert.equal((await w.send({ ...REPORT, what: "Med ja", listed: "yes" })).status, 201);
  assert.equal((await w.send({ ...REPORT, what: "Utan val" })).status, 201);
  const list = async () => ((await (await w.call("GET", "/api/reports")).json()) as { reports: Record<string, unknown>[] }).reports;
  assert.deepEqual((await list()).map((r) => r["what"]), ["Utan val", "Med ja"]);
  assert.deepEqual(Object.keys((await list())[0] ?? {}).sort(), ["description", "reference", "reportedOn", "status", "what"], "the choice itself is not in the answer");

  // The board starts on it: the status says nothing about the page.
  w.sheet.table[0] = { ...(w.sheet.table[0] as FaultReportRow), status: "Under åtgärd" };
  assert.equal((await list()).length, 2, "a new status listed a report its reporter kept off the page");
});

// ---------- The list ----------

test("the page lists what the board has neither hidden nor fixed, newest first", () => {
  const rows = [
    row({ reference: "FEL-A", status: "Ny" }),
    row({ reference: "FEL-B", status: "Dold" }),
    row({ reference: "FEL-C", status: "Åtgärdad" }),
    row({ reference: "FEL-D", status: "Under åtgärd" }),
    row({ reference: "FEL-E", status: "Väntar på delar" }),
    row({ reference: "FEL-F", status: "Väntar på reparation" }),
    // Typed over the dropdown: hidden and fixed all the same.
    row({ reference: "FEL-G", status: "dold" }),
    row({ reference: "FEL-H", status: "ÅTGÄRDAD" }),
    row({ reference: "FEL-I", status: "åtgärdad" }),
    row({ reference: "FEL-J", status: "Väntar på beslut" }),
    row({ reference: "FEL-K", listed: false }),
  ];
  assert.deepEqual(shownReports(rows).map((r) => r.reference), ["FEL-J", "FEL-F", "FEL-E", "FEL-D", "FEL-A"], "a fixed report leaves the list at once (Erik, 2026-12-19)");
});

test("the list comes from the spreadsheet with no name, email or photo, and a new report is on it at once, dated the day it came in", async () => {
  // 00.30 on 18 December in Stockholm: the club's day, not UTC's.
  const w = world({ at: "2026-12-17T23:30:00Z" });
  await w.send(REPORT, [photo(JPEG)]);
  const response = await w.call("GET", "/api/reports", { headers: { origin: DEV } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), DEV);
  const body = (await response.json()) as { reports: Record<string, unknown>[] };
  assert.deepEqual(body.reports, [{ reference: reportReferenceOf("id-1"), what: "Lampan i gymmet är trasig", description: "Den blinkar och slocknar.\nTaklampan vid löpbandet.", reportedOn: "2026-12-18", status: "Ny" }]);
});

test("a spreadsheet that cannot be read is a 502 the page can show, and is logged", async () => {
  const w = world();
  w.sheet.fail = true;
  const response = await w.call("GET", "/api/reports", { headers: { origin: WWW } });
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("access-control-allow-origin"), WWW);
  assert.ok(w.logs.some((l) => l.includes("reports.list_failed")));
});

// ---------- The routes ----------

test("the reports' routes answer the sites that show their page; signups still only the form's site", async () => {
  const w = world();
  for (const origin of [WWW, DEV]) {
    const preflight = await w.call("OPTIONS", "/api/reports", { headers: { origin } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
  }
  assert.equal((await w.call("GET", "/api/reports", { headers: { origin: "https://evil.example" } })).headers.get("access-control-allow-origin"), null);
  assert.equal((await w.call("GET", "/api/g/floda-forsfarare/offer", { headers: { origin: WWW } })).headers.get("access-control-allow-origin"), null, "the closed form's site does not read offers");
  assert.equal((await w.call("GET", "/api/g/floda-forsfarare/offer", { headers: { origin: DEV } })).headers.get("access-control-allow-origin"), DEV);
});

test("without the reports' configuration their routes are not there", async () => {
  const w = world({ reports: false });
  for (const [method, path] of [["GET", "/api/reports"], ["GET", "/api/reports/photos/id-1"]] as const) assert.equal((await w.call(method, path)).status, 404);
  assert.equal((await w.send(REPORT)).status, 404);
});

test("the reports are on once both secrets are set; quiet before, a warning with one of them", () => {
  const logger = memoryLogger();
  const db = { query: async () => { throw new Error("no database here"); } } as never;
  const sheet = memoryReportSheet() as never;
  const bucket = { put: async () => undefined, get: async () => null };
  // As wrangler.jsonc has it: the bucket and the sites are always there.
  const base = { SITE_ORIGIN: DEV, REPORT_PHOTOS: bucket, REPORTS_ORIGINS: `${WWW}, ${DEV}` };
  assert.equal(reportParts(base, db, null, BOARD, logger.log), undefined);
  assert.deepEqual(logger.lines, [], "off and quiet until the secrets are set");
  assert.equal(reportParts({ ...base, REPORTS_SHEET_ID: "sheet-1" }, db, sheet, BOARD, logger.log), undefined);
  assert.equal(logger.lines.length, 1);
  assert.match(logger.lines[0] ?? "", /config\.reports_incomplete.*TURNSTILE_SECRET/);
  const on = reportParts({ ...base, REPORTS_SHEET_ID: "sheet-1", TURNSTILE_SECRET: "secret-1" }, db, sheet, BOARD, logger.log);
  assert.deepEqual([on?.origins, on?.notify], [[WWW, DEV], BOARD]);
});

// ---------- The mail to the board ----------

test("the board's mail says what, the photos and who, and every value is escaped in its HTML", () => {
  const payload = { reference: "FEL-1A2B3C4D", what: "Hantel <b>trasig</b> & lös", description: "Rad ett\nRad två", photoUrls: ["https://api.example/api/reports/photos/k1"], name: "Nils", email: "nils@example.se" };
  const mail = render("fault-report", payload);
  assert.equal(mail.subject, "Felanmälan: Hantel <b>trasig</b> & lös");
  assert.equal(
    mail.text,
    "En ny felanmälan i klubbhuset, FEL-1A2B3C4D.\n\nVad: Hantel <b>trasig</b> & lös\nBeskrivning: Rad ett\nRad två\n\n" +
      "Bilder:\nhttps://api.example/api/reports/photos/k1\n\nAnmäld av: Nils, nils@example.se\n\n" +
      'Sätt status i kalkylarket Felanmälan, fliken Felanmälningar. Status "Åtgärdad" eller "Dold" tar bort anmälan från sidan med felanmälningar.',
  );
  assert.ok(mail.html.includes("Hantel &lt;b&gt;trasig&lt;/b&gt; &amp; lös") && !mail.html.includes("<b>trasig"), "text, never markup");
  assert.ok(mail.html.includes('<a href="https://api.example/api/reports/photos/k1">'));
  assert.ok(mail.html.includes("Rad ett<br>Rad två"));
  assert.deepEqual(mail.inline, []);
  assert.equal(render("fault-report", { ...payload, listed: true }).text, mail.text, "listed is what a mail queued before the choice says too");
  const unlisted = render("fault-report", { ...payload, listed: false });
  const kept = 'Sätt status i kalkylarket Felanmälan, fliken Felanmälningar. Anmälaren har valt att anmälan inte ska visas på sidan med felanmälningar: kolumnen "Visas på sidan" står på "Nej".';
  assert.ok(unlisted.text.endsWith(`\n\n${kept}`), unlisted.text);
  assert.ok(unlisted.html.includes("Anmälaren har valt att anmälan inte ska visas"));
  assert.throws(() => render("fault-report", { ...payload, listed: "no" }), /payload.listed is malformed/);
  const anonymous = render("fault-report", { ...payload, name: null, email: null, photoUrls: [], description: "" });
  assert.match(anonymous.text, /Beskrivning: ingen\n\nInga bilder\.\n\nAnmälaren lämnade inget namn eller e-post\./);
  assert.throws(() => render("fault-report", { ...payload, photoUrls: ["javascript:alert(1)"] }), /payload.photoUrls is malformed/);
  assert.throws(() => render("fault-report", { ...payload, what: 7 }), /payload.what is malformed/);
});

// ---------- The adapters ----------

test("a photo's type is read from its first bytes", () => {
  assert.deepEqual([JPEG, PNG, WEBP, GIF, new Uint8Array()].map(photoType), ["image/jpeg", "image/png", "image/webp", null, null]);
});

test("Sheets: a report is appended RAW, the rows read back by place, kept a minute, and read again after an append", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const calls: { method: string; url: string; body: string }[] = [];
  // The board's own column after "Visas på sidan" is theirs: not read, and no reason to refuse.
  // Its "Anmäld" decomposed, as some keyboards type it: the same header once read.
  let header = ["Anma\u0308ld", ...REPORT_SHEET_COLUMNS.slice(1), "Område"];
  let cutShort = false;
  let seconds = 1_800_000_000;
  const sheet = sheetsFaultReports({
    spreadsheetId: "sheet-1", tab: "Felanmälningar", clientEmail: "fff-api@club.iam.gserviceaccount.com",
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), now: () => new Date(seconds * 1000),
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", url: String(url), body: String(init?.body ?? "") });
      if (String(url).includes("oauth2")) return Response.json({ access_token: "token", expires_in: 3600 });
      if (init?.method === "POST") return cutShort ? new Response(new ReadableStream({ start: (c) => c.error(new Error("deadline")) }), { status: 200 }) : Response.json({});
      return Response.json({ values: [header, ["2026-12-17 13:00", "FEL-A", "Löpband", "Stannar", "https://x/1", "Nils", "n@x.se", "", "", "Ja"], ["", "", "Spegeln vid entrén"], ["", "", "", "", "", "", "", "Ny"], ["2026-12-17 14:00", "FEL-B", "Hantel", "", "", "", "", "Åtgärdad", "2026-12-17"], ["i telefon", "FEL-D", "Spisen", "", "", "", "", "Under a\u030Atgärd", "", " nej ", "Köket"]] });
    }) as typeof fetch,
  });

  const report: FaultReport = { id: "r1", reference: "FEL-C", what: "Matta", description: "Sliten", photoUrls: ["https://x/1", "https://x/2"], name: null, email: null, listed: true, createdAt: new Date("2026-12-17T12:00:00Z") };
  assert.deepEqual(reportRowOf(report), ["2026-12-17 13:00", "FEL-C", "Matta", "Sliten", "https://x/1\nhttps://x/2", "", "", "Ny", "", "Ja"]);
  assert.equal(reportRowOf({ ...report, listed: false }).at(-1), "Nej");
  assert.deepEqual(REPORT_SHEET_COLUMNS, ["Anmäld", "Referens", "Vad", "Beskrivning", "Bilder", "Namn", "E-post", "Status", "Åtgärdad den", "Visas på sidan"], "the sheet's layout, as the board's tab has it");

  const rows = await sheet.rows();
  assert.deepEqual(rows, [
    { reference: "FEL-A", what: "Löpband", description: "Stannar", reportedOn: "2026-12-17", status: "Ny", listed: true },
    { reference: "", what: "Spegeln vid entrén", description: "", reportedOn: null, status: "Ny", listed: true },
    { reference: "FEL-B", what: "Hantel", description: "", reportedOn: "2026-12-17", status: "Åtgärdad", listed: true },
    { reference: "FEL-D", what: "Spisen", description: "", reportedOn: null, status: "Under åtgärd", listed: false },
  ], "an empty status is a new report; a row the board typed in is one, without a reference or a day; a row that says nothing is not; text is read as NFC; only a \"Nej\" keeps a row off the page");
  const read = new URL(calls[1]?.url ?? "");
  assert.equal(decodeURIComponent(read.pathname), "/v4/spreadsheets/sheet-1/values/'Felanmälningar'!A1:J");
  assert.equal(read.searchParams.get("valueRenderOption"), "FORMATTED_VALUE");

  seconds += 30;
  await sheet.rows();
  assert.equal(calls.filter((c) => c.method === "GET").length, 1, "read once a minute at most");

  await sheet.append(report);
  const append = calls.find((c) => c.method === "POST" && c.url.includes("sheets.googleapis.com"));
  assert.equal(decodeURIComponent(new URL(append?.url ?? "").pathname), "/v4/spreadsheets/sheet-1/values/'Felanmälningar'!A1:append");
  assert.equal(new URL(append?.url ?? "").searchParams.get("valueInputOption"), "RAW");
  assert.deepEqual(JSON.parse(append?.body ?? ""), { values: [reportRowOf(report)] });
  await sheet.rows();
  assert.equal(calls.filter((c) => c.method === "GET").length, 2, "read again after an append");

  // Google wrote the row and said so, but the body was cut short at the deadline: not a failure.
  cutShort = true;
  await sheet.append(report);
  cutShort = false;

  header = ["Anmäld", "Vad"];
  seconds += 120;
  await assert.rejects(sheet.rows(), /header row/, "columns that moved are not read by place");
});

test("Sheets: a read that an append overlapped is not kept, so the new row is read at once after all", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  // A failed append too: Google may have written the row before the deadline cut the answer short.
  for (const appendStatus of [200, 500]) {
    let reads = 0;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const sheet = sheetsFaultReports({
      spreadsheetId: "sheet-1", tab: "Felanmälningar", clientEmail: "fff-api@club.iam.gserviceaccount.com",
      privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).includes("oauth2")) return Response.json({ access_token: "token", expires_in: 3600 });
        if (init?.method === "POST") return Response.json({}, { status: appendStatus });
        reads += 1;
        // The first read is answered as Google had it before the append, but only after the append.
        if (reads === 1) await held;
        return Response.json({ values: [[...REPORT_SHEET_COLUMNS]] });
      }) as typeof fetch,
    });
    const before = sheet.rows();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const appended = sheet.append({ id: "r1", reference: "FEL-C", what: "Matta", description: "", photoUrls: [], name: null, email: null, listed: true, createdAt: new Date("2026-12-17T12:00:00Z") });
    if (appendStatus === 200) await appended;
    else await assert.rejects(appended, /append 500/);
    release();
    await before;
    await sheet.rows();
    assert.equal(reads, 2, `after an append answered ${appendStatus}, the overlapped read was kept for a minute`);
  }
});

test("Turnstile: the token is checked with the secret, and a check that cannot be made is a no", async () => {
  const asked: URLSearchParams[] = [];
  const answering = (answer: () => Response) => turnstile("secret-1", (async (_url: string | URL | Request, init?: RequestInit) => (asked.push(init?.body as URLSearchParams), answer())) as typeof fetch);
  assert.equal(await answering(() => Response.json({ success: true })).passes("tok", "203.0.113.7"), true);
  assert.deepEqual(Object.fromEntries(asked[0] ?? []), { secret: "secret-1", response: "tok", remoteip: "203.0.113.7" });
  assert.equal(await answering(() => Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] })).passes("tok", ""), false);
  assert.equal(await answering(() => new Response("down", { status: 503 })).passes("tok", ""), false);
  assert.equal(await answering(() => { throw new Error("network"); }).passes("tok", ""), false);
  asked.length = 0;
  assert.equal(await answering(() => Response.json({ success: true })).passes("", "203.0.113.7"), false);
  assert.equal(asked.length, 0, "no token, no question");
});

// ---------- The database's copy, in memory and in Postgres ----------

// Postgres when TEST_DATABASE_URL names a database the tests may empty (CI's service container).
const url = process.env["TEST_DATABASE_URL"];
const pool = url ? new pg.Pool({ connectionString: url, max: 2 }) : null;
after(() => pool?.end());

async function freshPostgres(): Promise<FaultReports> {
  if (!pool) throw new Error("no TEST_DATABASE_URL");
  const client = await pool.connect();
  try {
    await migrate(client);
  } finally {
    client.release();
  }
  await pool.query("truncate fault_report");
  return postgresFaultReports(pooled(pool));
}

const implementations: [string, () => FaultReports | Promise<FaultReports>][] = [["memory", memoryFaultReports]];
if (pool) implementations.push(["postgres", freshPostgres]);

const stored = (id: string, at: string, over: Partial<FaultReport> = {}): FaultReport => ({
  id, reference: `FEL-${id.slice(-8).toUpperCase()}`, what: "Fel", description: "Beskrivning", photoUrls: ["https://api.example/api/reports/photos/k"], name: "Nils", email: "nils@example.se", listed: true, createdAt: new Date(at), ...over,
});

for (const [name, make] of implementations) {
  test(`${name}: reports come back as stored, oldest first until written, and reporters are forgotten after their time`, async () => {
    const reports = await make();
    const a = stored("00000000-0000-4000-8000-00000000000a", "2026-12-17T12:00:00Z");
    const b = stored("00000000-0000-4000-8000-00000000000b", "2026-12-16T12:00:00Z", { name: null, email: null, photoUrls: [], listed: false });
    await reports.add(a);
    await reports.add(b);
    await assert.rejects(reports.add({ ...a, id: "00000000-0000-4000-8000-00000000000c" }), "a reference is unique");
    assert.deepEqual(await reports.notInSheet(10), [b, a]);
    assert.deepEqual(await reports.notInSheet(1), [b]);
    await reports.inSheet(b.id, new Date("2026-12-17T13:00:00Z"));
    assert.deepEqual(await reports.notInSheet(10), [a]);
    assert.equal(await reports.alertOnce(a.id, new Date("2026-12-18T13:00:00Z")), true);
    assert.equal(await reports.alertOnce(a.id, new Date("2026-12-18T14:00:00Z")), false, "once per report");
    assert.equal(await reports.alertOnce("00000000-0000-4000-8000-00000000000f", new Date("2026-12-18T14:00:00Z")), false, "no such report");
    assert.equal(await reports.forgetReporters(new Date("2026-12-17T12:00:00Z")), 0, "b has nothing to forget; a is not older");
    assert.equal(await reports.forgetReporters(new Date("2026-12-17T12:00:01Z")), 1);
    assert.deepEqual(await reports.notInSheet(10), [{ ...a, name: null, email: null }]);
  });
}
