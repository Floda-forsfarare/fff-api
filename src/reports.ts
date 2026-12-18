/**
 * The clubhouse's fault reports: something broken, or something that needs seeing to, anywhere in
 * the clubhouse, such as a lamp in the gym or a handle on a kitchen drawer. Anyone may report one,
 * behind Cloudflare Turnstile and the rate limit, and reporting is kept short on purpose (Erik,
 * 2026-12-18): what needs doing is the one field asked for, and the board adds what it needs in the
 * spreadsheet afterwards. A report is kept in the database as it was sent, mailed to the board
 * (info@) and written to the board's spreadsheet, where the board sets its status. The site's page
 * for fault reports lists them from the spreadsheet, so that a fault already reported is not
 * reported again: all of them but those the board hides ("Dold") and those fixed more than 30 days
 * ago.
 *
 * Photos go to the board only. They are kept in R2 and linked from the spreadsheet and the mail,
 * under an address nobody can guess, and never listed on the page.
 */
import { createHash } from "node:crypto";

import type { Deps, FaultReportDeps, Reply } from "./deps.ts";
import type { FaultReport, FaultReportRow } from "./ports.ts";

export const MAX_PHOTOS = 3;
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_WHAT = 120;
const MAX_DESCRIPTION = 2000;
const MAX_NAME = 100;
const MAX_EMAIL = 254;
/** How long a fixed fault stays on the page, from the day the board says it was fixed. */
const FIXED_SHOWN_DAYS = 30;
/**
 * The reporter's name and email are kept this long in the database, then cleared (the cron). Short
 * of a year, so the site's privacy policy ("högst ett år") holds even if the cron is late; the
 * photos' R2 rule has the same 360 days. The board's spreadsheet has its own copy, which the board
 * clears (fff-site's docs/drift.md).
 */
export const KEEP_REPORTER_DAYS = 360;
/** At most this many reports are written to the spreadsheet per cron run. */
const SHEET_BATCH = 20;

export const STATUS_NEW = "Ny";
export const STATUS_HIDDEN = "Dold";
export const STATUS_FIXED = "Åtgärdad";

export const reportReferenceOf = (id: string): string => `FEL-${createHash("sha256").update(id).digest("hex").slice(0, 8).toUpperCase()}`;

/** The photo's type from its first bytes, never from what the browser says it is. */
export function photoType(bytes: Uint8Array): string | null {
  const starts = (...prefix: number[]): boolean => prefix.every((byte, i) => bytes[i] === byte);
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0x52, 0x49, 0x46, 0x46) && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";
  return null;
}

export const stockholmDay = (at: Date): string => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Stockholm", dateStyle: "short" }).format(at);
const daysBefore = (isoDay: string, days: number): string => new Date(Date.parse(`${isoDay}T12:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
/** One line of text: control characters (a line break in a subject, say) are not taken. */
const oneLine = (value: string): boolean => !/[\u0000-\u001f\u007f]/.test(value);
/** Line breaks and tabs are fine in a description; other control characters are not. */
const plainText = (value: string): boolean => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);

const text = (form: FormData, name: string): string => {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
};

type Valid = { readonly what: string; readonly description: string; readonly name: string | null; readonly email: string | null; readonly photos: readonly File[] };

/** The form's fields, or what is wrong with them, in words the visitor can act on. Only `what` is asked for. */
export function validateReport(form: FormData): { readonly ok: true; readonly report: Valid } | { readonly ok: false; readonly errors: readonly string[] } {
  const errors: string[] = [];
  const what = text(form, "what");
  const description = text(form, "description").replaceAll("\r\n", "\n");
  const name = text(form, "name");
  const email = text(form, "email");
  const photos = form.getAll("photos").filter((value): value is File => typeof value !== "string" && value.size > 0);

  if (!what) errors.push("Skriv vad som behöver åtgärdas.");
  else if (what.length > MAX_WHAT || !oneLine(what)) errors.push(`Skriv vad som behöver åtgärdas på en rad, med högst ${MAX_WHAT} tecken.`);
  if (description.length > MAX_DESCRIPTION || !plainText(description)) errors.push(`Beskrivningen får vara högst ${MAX_DESCRIPTION} tecken.`);
  if (name.length > MAX_NAME || !oneLine(name)) errors.push(`Namnet får vara högst ${MAX_NAME} tecken.`);
  if (email && (email.length > MAX_EMAIL || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) errors.push("Kontrollera e-postadressen, eller lämna den tom.");
  if (photos.length > MAX_PHOTOS) errors.push(`Bifoga högst ${MAX_PHOTOS} bilder.`);
  if (photos.some((photo) => photo.size > MAX_PHOTO_BYTES)) errors.push(`En bild får vara högst ${MAX_PHOTO_BYTES / 1024 / 1024} MB.`);

  return errors.length > 0 ? { ok: false, errors } : { ok: true, report: { what, description, name: name || null, email: email || null, photos } };
}

/** What the mail to the board carries. Read back by src/mail.ts when it is sent. */
export type FaultReportMail = {
  readonly reference: string;
  readonly what: string;
  readonly description: string;
  readonly photoUrls: readonly string[];
  readonly name: string | null;
  readonly email: string | null;
};

/**
 * A report from the site, once src/http.ts has counted it against the rate limit. `origin` is
 * this API's own address, which the photo links are built on. Answers 201 with the report's reference once it is kept and its mail queued; the spreadsheet
 * is written then too, or by the cron if Google does not answer.
 */
export async function submitReport(deps: Deps, reports: FaultReportDeps, form: FormData, clientIp: string, origin: string): Promise<Reply> {
  const { log, newId, now, outbox } = deps;

  const checked = validateReport(form);
  if (!checked.ok) return { status: 400, body: { errors: checked.errors } };

  // Before the robot check, which takes each token once: a photo refused here needs no new one.
  const photos: { readonly file: File; readonly type: string }[] = [];
  for (const file of checked.report.photos) {
    const type = photoType(new Uint8Array(await file.slice(0, 12).arrayBuffer()));
    if (!type) return { status: 400, body: { errors: ["Bilderna kan vara JPEG, PNG eller WebP."] } };
    photos.push({ file, type });
  }

  if (!(await reports.captcha.passes(text(form, "cf-turnstile-response"), clientIp))) {
    log("warn", "reports.captcha_refused", {});
    return { status: 403, body: { errors: ["Robotkontrollen gick inte igenom. Ladda om sidan och försök igen."] } };
  }

  const id = newId();
  const photoUrls: string[] = [];
  for (const photo of photos) {
    // The key is the photo's whole address on the API: a random id, so it cannot be guessed.
    const key = newId();
    await reports.photos.put(key, photo.file, photo.type);
    photoUrls.push(`${origin}/api/reports/photos/${key}`);
  }

  const { what, description, name, email } = checked.report;
  const report: FaultReport = { id, reference: reportReferenceOf(id), what, description, photoUrls, name, email, createdAt: now() };
  await reports.store.add(report);
  const payload: FaultReportMail = { reference: report.reference, what, description, photoUrls, name, email };
  await outbox.enqueue({ id: newId(), to: reports.notify, template: "fault-report", payload });
  log("info", "reports.reported", { reference: report.reference, photos: photoUrls.length });

  try {
    await reports.sheet.append(report);
    await reports.store.inSheet(report.id, now());
  } catch (error) {
    // Kept and mailed already: the cron writes it to the spreadsheet later.
    log("warn", "reports.sheet_deferred", { reference: report.reference, error: error instanceof Error ? error.message : String(error) });
  }
  return { status: 201, body: { reference: report.reference } };
}

/** A status as the board may have typed it over the dropdown: "dold" hides a report as "Dold" does. */
const isStatus = (status: string, wanted: string): boolean => status.toLocaleLowerCase("sv-SE") === wanted.toLocaleLowerCase("sv-SE");

/**
 * Which of the spreadsheet's reports the page shows on `today`, newest (the sheet's last) first. A
 * fixed one goes out spelt "Åtgärdad" however it was typed: that is the word the site looks for.
 */
export function shownReports(rows: readonly FaultReportRow[], today: string): FaultReportRow[] {
  const since = daysBefore(today, FIXED_SHOWN_DAYS);
  return rows
    .filter((row) => !isStatus(row.status, STATUS_HIDDEN) && (!isStatus(row.status, STATUS_FIXED) || (row.fixedOn !== null && row.fixedOn >= since)))
    .map((row) => (isStatus(row.status, STATUS_FIXED) ? { ...row, status: STATUS_FIXED } : row))
    .reverse();
}

/** The reports the site lists. Never the reporter's name, email or photos. */
export async function listReports(deps: Deps, reports: FaultReportDeps): Promise<Reply> {
  try {
    return { status: 200, body: { reports: shownReports(await reports.sheet.rows(), stockholmDay(deps.now())) } };
  } catch (error) {
    deps.log("error", "reports.list_failed", { error: error instanceof Error ? error.message : String(error) });
    return { status: 502, body: { error: "the list could not be read" } };
  }
}

/** A photo, for the board, who follows its link from the spreadsheet or the mail. */
export async function photo(reports: FaultReportDeps, key: string): Promise<Response> {
  const found = /^[A-Za-z0-9-]{1,64}$/.test(key) ? await reports.photos.get(key) : null;
  // Only what the upload let in is served as an image, whatever was stored.
  if (!found || !["image/jpeg", "image/png", "image/webp"].includes(found.contentType)) return new Response("not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  return new Response(found.body, {
    headers: {
      "Content-Type": found.contentType,
      "Cache-Control": "private, max-age=86400",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Referrer-Policy": "no-referrer",
    },
  });
}

/**
 * The cron's part: reports the spreadsheet did not take are written now, and reporters' names and
 * emails older than KEEP_REPORTER_DAYS are cleared. A report still not written after a day is told to a person.
 * Runs hourly (src/worker.ts).
 */
export async function reportChores(deps: Deps, reports: FaultReportDeps): Promise<{ readonly written: number; readonly unwritten: number; readonly forgotten: number }> {
  const now = deps.now();
  let written = 0;
  let unwritten = 0;
  for (const report of await reports.store.notInSheet(SHEET_BATCH)) {
    // A report sent in the last minute may still be in its own append (an 8 s deadline): left to
    // the next run, so that it is not written twice.
    if (now.getTime() - report.createdAt.getTime() < 60_000) continue;
    try {
      await reports.sheet.append(report);
      await reports.store.inSheet(report.id, deps.now());
      written++;
    } catch (error) {
      unwritten++;
      const reason = error instanceof Error ? error.message : String(error);
      // A warning each hour; a person is told once it has failed for a day, below.
      deps.log("warn", "reports.sheet_failed", { reference: report.reference, error: reason });
      // Told once, in the first run after the report is a day old: a day of failures is no blip.
      if (now.getTime() - report.createdAt.getTime() > 86_400_000 && (await reports.store.alertOnce(report.id, now))) await deps.alert("A fault report is not in the spreadsheet", `${report.reference}, sent ${report.createdAt.toISOString()}, still not written: ${reason}`);
    }
  }
  const forgotten = await reports.store.forgetReporters(new Date(now.getTime() - KEEP_REPORTER_DAYS * 86_400_000));
  return { written, unwritten, forgotten };
}
