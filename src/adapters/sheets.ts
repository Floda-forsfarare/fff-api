/**
 * Signups as rows in the board's Google spreadsheet, through the Sheets REST API with fetch.
 *
 * The service account signs a short-lived token request with its private key (RS256, WebCrypto, so
 * the same code runs in Node and in a Worker);
 * the spreadsheet must be shared with the service account's address as an editor. One row per
 * person, appended below what is there. Values are written RAW: Sheets stores them as they are
 * and never reads a cell as a formula, whatever a visitor typed.
 *
 * The personnummer is written in the clear. That is the board's choice for as long as the
 * spreadsheet is the registry; who can open the spreadsheet can read it.
 */
import type { FaultReport, FaultReportRow, ReportSheet, IntakeSignup, SignupIntake } from "../ports.ts";

export type SheetsConfig = {
  readonly spreadsheetId: string;
  /** The tab that takes the rows. Its first row should hold SHEET_COLUMNS. */
  readonly tab: string;
  readonly clientEmail: string;
  /** The service account's private key, PEM. */
  readonly privateKey: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
  /** For the token and the append together. Shorter than the 15 s the site's form waits for an answer. */
  readonly deadlineMs?: number;
};

/** The header row, in the order the rows are written. "Betald" is the board's own column. */
export const SHEET_COLUMNS: readonly string[] = [
  "Anmäld", "Referens", "Säsong", "Medlemskap", "Huvudkontakt", "Förnamn", "Efternamn", "Personnummer", "E-post", "Mobil",
  "Målsman", "Målsman kontakt", "Paddlingsgrupper", "Tävlingslicens", "Gym", "Gym kr", "Nyckel till", "Summa hushåll kr", "Betalar senast", "Betald",
];

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const base64url = (value: string | Buffer): string => Buffer.from(value).toString("base64url");
const yes = (value: boolean): string => (value ? "Ja" : "Nej");
const stockholm = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Stockholm", dateStyle: "short", timeStyle: "short" });

/** One row per person. The household's total stands on the first row only, so a column sum is right. */
export function rowsOf(signup: IntakeSignup): (string | number)[][] {
  return signup.people.map((p, i) => [
    stockholm.format(signup.receivedAt),
    signup.reference,
    signup.season,
    signup.planName,
    yes(p.primary),
    p.firstName,
    p.lastName,
    `${p.personnummer.slice(0, 8)}-${p.personnummer.slice(8)}`,
    p.email ?? "",
    p.phone ?? "",
    p.guardianName ?? "",
    p.guardianContact ?? "",
    p.paddlingGroups.join(", "),
    yes(p.tavlingslicens),
    yes(p.gymKr !== null),
    p.gymKr ?? "",
    p.keyEmail ?? "",
    i === 0 ? signup.totalKr : "",
    signup.payLaterBy ?? "",
    // "Betald" is the board's column, left empty unless the payment is already known.
    ...(signup.paid ? [signup.paid] : []),
  ]);
}

type Account = Pick<SheetsConfig, "clientEmail" | "privateKey" | "fetch" | "now">;

/** The service account's access token: asked for once, reused until a minute before it runs out. */
function googleToken(config: Account): { readonly get: (signal: AbortSignal) => Promise<string>; readonly drop: () => void } {
  const send = config.fetch ?? fetch;
  const now = config.now ?? (() => new Date());
  let token: { readonly value: string; readonly expiresAt: number } | null = null;
  let signingKey: Awaited<ReturnType<typeof crypto.subtle.importKey>> | null = null;

  /** The PEM key as a WebCrypto key, imported once. A Google key is PKCS #8 ("BEGIN PRIVATE KEY"). */
  async function sign(text: string): Promise<Buffer> {
    signingKey ??= await crypto.subtle.importKey("pkcs8", Buffer.from(config.privateKey.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, ""), "base64"), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
    return Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signingKey, new TextEncoder().encode(text)));
  }

  async function accessToken(signal: AbortSignal): Promise<string> {
    const seconds = Math.floor(now().getTime() / 1000);
    if (token && token.expiresAt - 60 > seconds) return token.value;
    const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify({ iss: config.clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: seconds, exp: seconds + 3600 }))}`;
    const assertion = `${unsigned}.${base64url(await sign(unsigned))}`;
    const response = await send(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
      signal,
    });
    // Every answer is read to its end, so its connection goes back to the pool.
    const answer = await response.text();
    // The status only: the body of a refusal can repeat what was sent.
    if (!response.ok) throw new Error(`Google token ${response.status}`);
    const body = JSON.parse(answer) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== "string") throw new Error("Google token: no access token in the answer");
    token = { value: body.access_token, expiresAt: seconds + (typeof body.expires_in === "number" ? body.expires_in : 3600) };
    return token.value;
  }

  return { get: accessToken, drop: () => void (token = null) };
}

const tabRange = (tab: string, cells: string): string => encodeURIComponent(`'${tab.replaceAll("'", "''")}'!${cells}`);

export function sheetsIntake(config: SheetsConfig): SignupIntake {
  const send = config.fetch ?? fetch;
  const token = googleToken(config);
  const range = encodeURIComponent(`'${config.tab.replaceAll("'", "''")}'!A1`);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(config.spreadsheetId)}/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

  return {
    async accept(signup) {
      // One deadline for both calls: the member must get an answer, yes or no, while the form still waits.
      const signal = AbortSignal.timeout(config.deadlineMs ?? 12_000);
      const response = await send(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${await token.get(signal)}`, "Content-Type": "application/json" },
        body: JSON.stringify({ values: rowsOf(signup) }),
        signal,
      });
      // Read to its end so the connection is reused. The status is already known from the headers:
      // a body cut short at the deadline must not turn a row that was written into a failure.
      await response.arrayBuffer().catch(() => undefined);
      if (response.status === 401) token.drop();
      if (!response.ok) throw new Error(`Google Sheets append ${response.status}`);
    },
  };
}

// ---------- The clubhouse's fault reports ----------

/**
 * The tab's header row, in the order the rows are written. "Status" and "Åtgärdad den" are the
 * board's. "Visas på sidan" is the reporter's choice, which the board may change. Any column after
 * it, such as "Område", is the board's own: the API neither writes nor reads it.
 */
export const REPORT_SHEET_COLUMNS: readonly string[] = ["Anmäld", "Referens", "Vad", "Beskrivning", "Bilder", "Namn", "E-post", "Status", "Åtgärdad den", "Visas på sidan"];

/** A new report's row: "Ny" until the board says otherwise, and no day fixed. */
export const reportRowOf = (report: FaultReport): string[] => [
  stockholm.format(report.createdAt),
  report.reference,
  report.what,
  report.description,
  report.photoUrls.join("\n"),
  report.name ?? "",
  report.email ?? "",
  "Ny",
  "",
  report.listed ? "Ja" : "Nej",
];

export type ReportSheetConfig = Account & {
  readonly spreadsheetId: string;
  readonly tab: string;
  /** How long a read of the rows is reused. The site's page asks on every visit. */
  readonly cacheMs?: number;
  readonly deadlineMs?: number;
};

/**
 * The board's spreadsheet of fault reports. Rows are appended RAW, like a signup's. The rows read
 * back are kept for a minute in this isolate, so the page's visits do not each cost a request
 * to Google; a report appended here is read back at once.
 */
export function sheetsFaultReports(config: ReportSheetConfig): ReportSheet {
  const send = config.fetch ?? fetch;
  const now = config.now ?? (() => new Date());
  const token = googleToken(config);
  const base = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(config.spreadsheetId)}/values/`;
  let cached: { readonly at: number; readonly rows: readonly FaultReportRow[] } | null = null;
  /** Appends tried so far: a read that an append overlapped may lack its row, so it is not kept. */
  let appends = 0;

  /** The answer's body, or null if it was cut short: the status decides, as for a signup's row. */
  async function call(url: string, init: RequestInit, what: string): Promise<string | null> {
    const signal = AbortSignal.timeout(config.deadlineMs ?? 8_000);
    const response = await send(url, { ...init, headers: { Authorization: `Bearer ${await token.get(signal)}`, "Content-Type": "application/json" }, signal });
    // Read to its end, so its connection goes back to the pool. A body cut short at the deadline
    // must not turn a row that was written into a failure, and a second row by the cron.
    const body = await response.text().catch(() => null);
    if (response.status === 401) token.drop();
    // The status only: the body of a refusal can repeat what was sent.
    if (!response.ok) throw new Error(`Google Sheets ${what} ${response.status}`);
    return body;
  }

  return {
    async append(report) {
      try {
        await call(`${base}${tabRange(config.tab, "A1")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { method: "POST", body: JSON.stringify({ values: [reportRowOf(report)] }) }, "append");
      } finally {
        // Also when it failed: Google may have written the row before the deadline cut it short.
        appends++;
        cached = null;
      }
    },
    async rows() {
      if (cached && now().getTime() - cached.at < (config.cacheMs ?? 60_000)) return cached.rows;
      const seen = appends;
      // As shown: "Anmäld" comes back as the text it was written as.
      const answer = await call(`${base}${tabRange(config.tab, "A1:J")}?valueRenderOption=FORMATTED_VALUE`, { method: "GET" }, "read");
      if (answer === null) throw new Error("Google Sheets read: the answer was cut short");
      const body = JSON.parse(answer) as { values?: unknown };
      // NFC: an "Å" typed as "A" and a ring is still the "Å" of "Åtgärdad" and of the header.
      const values = Array.isArray(body.values) ? (body.values as unknown[][]).map((row) => row.map((cell) => (typeof cell === "string" ? cell.normalize("NFC").trim() : String(cell ?? "")))) : [];
      // The page reads columns by place: a header that moved means the columns did too.
      if (REPORT_SHEET_COLUMNS.some((name, i) => values[0]?.[i] !== name)) throw new Error("the fault report sheet's header row is not the expected one");
      const rows = values
        .slice(1)
        // What needs doing is what makes a row a report: one the board typed in has no reference.
        .filter((row) => row[2])
        .map(([reportedAt = "", reference = "", what = "", description = "", , , , status = "", , listed = ""]) => ({
          reference,
          what,
          description,
          // "Anmäld" is written as "yyyy-mm-dd hh:mm"; a row the board typed in may hold anything.
          reportedOn: /^\d{4}-\d{2}-\d{2}/.test(reportedAt) ? reportedAt.slice(0, 10) : null,
          status: status || "Ny",
          // Empty in a row from before the column, or one the board typed in: listed, as they were.
          listed: listed.toLocaleLowerCase("sv-SE") !== "nej",
        }));
      if (seen === appends) cached = { at: now().getTime(), rows };
      return rows;
    },
  };
}
