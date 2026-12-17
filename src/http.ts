/**
 * The HTTP surface, on the web-standard Request and Response so it runs unchanged on Node, a
 * serverless function or a worker. The host supplies the client's address, because only it knows
 * which proxy header to trust.
 *
 *   GET  /api/g/{slug}/offer      what the club sells today
 *   POST /api/g/{slug}/quote      the lines and total for a draft
 *   POST /api/signup              the signup, answered with the checkout URL
 *   POST /api/stripe/webhook      payment completion, from the payment provider only
 *   GET  /api/reports              the clubhouse's fault reports, as the site lists them
 *   POST /api/reports              a fault report, as multipart form data with up to three photos
 *   GET  /api/reports/photos/{key} a report's photo, for the board
 *
 * The first three are the contract in fff-site's lib/member-api.ts, the reports' in lib/reports-api.ts.
 */
import type { Deps, Reply } from "./deps.ts";
import { listReports, MAX_PHOTO_BYTES, MAX_PHOTOS, photo, submitReport } from "./reports.ts";
import { paid } from "./paid.ts";
import { offer, quote, signup } from "./signup.ts";

const MAX_BODY_BYTES = 64 * 1024;
/** A report with its photos: each photo at its largest, and room for the fields and the form's framing. */
const MAX_REPORT_BYTES = MAX_PHOTOS * MAX_PHOTO_BYTES + MAX_BODY_BYTES;
const WEBHOOK = "/api/stripe/webhook";
const REPORTS = "/api/reports";
const isReportsPath = (pathname: string): boolean => pathname === REPORTS || pathname.startsWith(`${REPORTS}/`);

/**
 * Only the club's own site may read answers from a browser: the signup form's site, and for the
 * fault reports' routes the sites that show the page for them. This is not access control (anything
 * that is not a browser ignores it); the rate limit and the validation are what protect signup.
 */
function cors(deps: Deps, request: Request, pathname: string): Record<string, string> {
  const origin = request.headers.get("origin") ?? "";
  const allowed = isReportsPath(pathname) ? (deps.faultReports?.origins ?? []).includes(origin) : origin === deps.club.siteOrigin;
  return allowed
    ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "600", Vary: "Origin" }
    : { Vary: "Origin" };
}

const json = (reply: Reply, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers } });

/**
 * The body as text, or null when it is larger than any honest request. The limit is enforced
 * while reading: a body sent without a Content-Length is dropped at the limit, not held in memory.
 */
async function bodyText(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop early cancels the stream.
  for await (const chunk of request.body ?? []) {
    if ((size += chunk.byteLength) > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parse(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

/** Every request is logged with its outcome; one that throws is answered 500, never left hanging. */
export async function handle(deps: Deps, request: Request, clientIp: string): Promise<Response> {
  const started = performance.now();
  const { pathname } = new URL(request.url);
  let response: Response;
  try {
    response = await route(deps, request, pathname, clientIp);
  } catch (error) {
    deps.log("error", "request.failed", { method: request.method, path: pathname, error: error instanceof Error ? error.message : String(error) });
    // With the CORS headers, so the club's site can tell a failing server from a failing network.
    response = json({ status: 500, body: { error: "internal error" } }, pathname === WEBHOOK ? {} : cors(deps, request, pathname));
  }
  deps.log(response.status >= 500 ? "error" : "info", "request", { method: request.method, path: pathname, status: response.status, ms: Math.round(performance.now() - started) });
  return response;
}

async function route(deps: Deps, request: Request, pathname: string, clientIp: string): Promise<Response> {
  const method = request.method;

  // The webhook is called by the payment provider's servers: no CORS, and the raw body is signed.
  if (pathname === WEBHOOK) {
    // Payment is by hand: there is no checkout to report on, and nothing behind this route is wired.
    if (deps.manual) return json({ status: 404, body: { error: "not found" } });
    if (method !== "POST") return json({ status: 405, body: { error: "method not allowed" } });
    const raw = await bodyText(request);
    if (raw === null) return json({ status: 413, body: { error: "too large" } });
    return json(await paid(deps, raw, request.headers.get("stripe-signature") ?? ""));
  }

  const headers = cors(deps, request, pathname);
  if (method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (isReportsPath(pathname)) return reportsRoute(deps, request, pathname, clientIp, headers);

  const club = `/api/g/${deps.club.slug}`;
  if (method === "GET" && pathname === `${club}/offer`) return json(offer(deps), headers);

  if (method === "POST" && (pathname === `${club}/quote` || pathname === "/api/signup")) {
    const raw = await bodyText(request);
    if (raw === null) return json({ status: 413, body: { errors: ["Förfrågan är för stor."] } }, headers);
    const body = parse(raw);
    if (pathname === `${club}/quote`) return json(quote(deps, body), headers);
    // The site sends the club's slug with a signup; one for another club is not ours to take.
    const slug = typeof body === "object" && body !== null ? (body as Record<string, unknown>)["slug"] : undefined;
    if (slug !== deps.club.slug) return json({ status: 404, body: { errors: ["Okänd förening."] } }, headers);
    return json(await signup(deps, body, clientIp), headers);
  }

  return json({ status: 404, body: { error: "not found" } }, headers);
}

async function reportsRoute(deps: Deps, request: Request, pathname: string, clientIp: string, headers: Record<string, string>): Promise<Response> {
  const reports = deps.faultReports;
  if (!reports) return json({ status: 404, body: { error: "not found" } }, headers);
  const method = request.method;
  if (pathname === REPORTS && method === "GET") return json(await listReports(deps, reports), headers);
  if (pathname === REPORTS && method === "POST") {
    // A browser always says how large a form is; without it the body would be read to its end.
    const length = request.headers.get("content-length") ?? "";
    if (!/^\d+$/.test(length)) return json({ status: 411, body: { errors: ["Förfrågan saknar längd."] } }, headers);
    if (Number(length) > MAX_REPORT_BYTES) return json({ status: 413, body: { errors: ["Bilderna är för stora tillsammans."] } }, headers);
    // Counted before the form is read: a sender over the limit never has 30 MB held for them.
    if (!(await deps.limiter.consume(`reports:${clientIp}`))) return json({ status: 429, body: { errors: ["För många försök. Vänta en minut och försök igen."] } }, headers);
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return json({ status: 400, body: { errors: ["Formuläret kunde inte läsas."] } }, headers);
    }
    return json(await submitReport(deps, reports, form, clientIp, new URL(request.url).origin), headers);
  }
  if (pathname.startsWith(`${REPORTS}/photos/`) && method === "GET") return photo(reports, pathname.slice(`${REPORTS}/photos/`.length));
  return json({ status: 404, body: { error: "not found" } }, headers);
}
