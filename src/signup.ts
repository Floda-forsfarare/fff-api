/**
 * Offer, quote and signup: the public, unauthenticated side. Someone joining the club has no
 * account yet, so every request body is `unknown` until it has been read field by field, and
 * every amount is computed here from the club's configuration.
 */
import { checkoutOf, payLaterBy } from "./checkout.ts";
import { PADDLING_GROUPS } from "./club.ts";
import type { Deps, Reply } from "./deps.ts";
import { parsePersonnummer } from "./pnr.ts";
import { feeLines, gymPriceKr, isMinor, MAX_PEOPLE, planAgeRefusal, planBirthYears, signupMonth, totalKr } from "./pricing.ts";
import type { ClubConfig, FeePerson, PlanConfig } from "./pricing.ts";


type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const PHONE = /^\+?[0-9][0-9 -]{5,18}$/;

/**
 * A phone number in one form, however it was written, so the board's registry can be searched
 * and a Swish payment matched: its digits with the country code first and no plus, as Swish and
 * the bank report a payer (46701234567 for 070-123 45 67, 4791234567 for +47 912 34 567). The
 * spreadsheet and the database keep this form. Anything that is not recognised is returned as
 * typed (trimmed), for PHONE to judge. The site's form (lib/signup-form.ts) reads numbers the same
 * way but shows a Swedish mobile as 070-123 45 67 to the visitor; this turns that into the stored form.
 */
export function formatPhone(input: string): string {
  const typed = input.trim();
  // "+46 (0)70": the trunk zero some write in brackets, dropped only right after the country code.
  const compact = typed.replace(/^((?:\+|00)\s*\d{1,3})[\s\-.\u2010-\u2015]*\(0\)/, "$1").replace(/[\s\-().\u2010-\u2015]/g, "");
  let national: string;
  // At most one trunk zero after the country code: "+46 0070" is a mistake, left to the foreign
  // rule below with every digit, so that formatting a formatted number never changes it again.
  if (/^(?:\+|00)460?[1-9]\d{6,10}$/.test(compact)) national = `0${compact.replace(/^(?:\+|00)460?/, "")}`;
  // Without + or 00, 46 is the country code only in front of a mobile number; anything else is
  // kept as typed rather than read as Swedish and losing its first digits.
  else if (/^460?7\d{8}$/.test(compact)) national = `0${compact.replace(/^460?/, "")}`;
  else if (/^(?:\+|00)[1-9]\d{6,14}$/.test(compact)) return compact.replace(/^(?:\+|00)/, "");
  else if (/^0[1-9]\d{5,10}$/.test(compact)) national = compact;
  else return typed;
  // The trunk zero gives way to the country code.
  return `46${national.slice(1)}`;
}
const MAX_TEXT = 200;

const closed = (club: ClubConfig): Reply => ({ status: 409, body: { errors: [`Anmälan till säsong ${club.season} är stängd.`] } });


// ---------- Offer ----------

export function offer({ club, now, manual }: Deps): Reply {
  const gym = (band: "adult" | "junior" | "pensioner"): number => gymPriceKr(club, band);
  return {
    status: 200,
    body: {
      club: club.name,
      season: club.season,
      open: signupMonth(club.season, now()) !== null,
      // Who may choose each plan, as birth years (null: open at that end), so the form needs no age rule.
      plans: club.plans.map((plan) => {
        const born = planBirthYears(plan, club.season);
        return { code: plan.code, name: plan.name, priceKr: plan.priceKr, household: plan.household, bornFrom: born.from, bornUntil: born.until };
      }),
      gymKr: { adult: gym("adult"), junior: gym("junior"), pensioner: gym("pensioner") },
      stadgarUrl: club.stadgarUrl,
      privacyUrl: club.privacyUrl,
      // How to pay when the club takes payments by hand; null means the signup leads to a checkout.
      manual: manual ? { swish: manual.swish, bankgiro: manual.bankgiro, payLaterBy: payLaterBy(now()) } : null,
    },
  };
}

// ---------- Quote ----------

/** A draft may be half filled in: names can be empty and a birth year 0. Only the shape is checked. */
function draftPeople(value: unknown): FeePerson[] | null {
  if (!Array.isArray(value) || value.length > MAX_PEOPLE) return null;
  const people: FeePerson[] = [];
  for (const p of value) {
    if (!isRecord(p)) return null;
    const birthYear = typeof p["birthYear"] === "number" && Number.isInteger(p["birthYear"]) ? p["birthYear"] : 0;
    people.push({
      firstName: text(p["firstName"]).slice(0, MAX_TEXT),
      lastName: text(p["lastName"]).slice(0, MAX_TEXT),
      birthYear,
      gym: p["gym"] === true,
      tavlingslicens: p["tavlingslicens"] === true,
    });
  }
  return people;
}

export function quote({ club, now }: Deps, body: unknown): Reply {
  if (signupMonth(club.season, now()) === null) return closed(club);
  const plan = isRecord(body) ? club.plans.find((p) => p.code === body["planCode"]) : undefined;
  const people = isRecord(body) ? draftPeople(body["people"]) : null;
  if (!plan || !people) return { status: 400, body: { errors: ["Ogiltig förfrågan."] } };
  const lines = feeLines(club, plan, people);
  return { status: 200, body: { lines, totalKr: totalKr(lines) } };
}

// ---------- Signup ----------

export type ValidPerson = FeePerson & {
  readonly personnummer: string;
  readonly email: string | null;
  readonly phone: string | null;
  readonly paddlingGroups: readonly string[];
  readonly guardianName: string | null;
  readonly guardianContact: string | null;
};

export type ValidSignup = { readonly plan: PlanConfig; readonly people: readonly ValidPerson[] };

/** The rules the form mirrors (flodaforsfarare-site, lib/signup-form.ts). This is the check that counts. */
export function validateSignup(club: ClubConfig, body: unknown): { readonly ok: true; readonly signup: ValidSignup } | { readonly ok: false; readonly errors: string[] } {
  if (!isRecord(body)) return { ok: false, errors: ["Ogiltig förfrågan."] };
  const plan = club.plans.find((p) => p.code === body["planCode"]);
  if (!plan) return { ok: false, errors: ["Okänd medlemskapstyp."] };
  const raw = body["people"];
  if (!Array.isArray(raw)) return { ok: false, errors: ["Ogiltig förfrågan: personer måste vara en lista."] };

  const errors: string[] = [];
  if (raw.length < 1) errors.push("Minst en person krävs.");
  if (!plan.household && raw.length > 1) errors.push("Medlemskapstypen gäller en person.");
  if (raw.length > MAX_PEOPLE) return { ok: false, errors: [`Max ${MAX_PEOPLE} personer per hushåll.`] };
  if (body["stadgarConsent"] !== true) errors.push("Du behöver godkänna stadgarna.");
  if (body["stadningConsent"] !== true) errors.push("Du behöver godkänna vår- och höststädningen.");

  const seen = new Set<string>();
  const people: ValidPerson[] = [];
  raw.forEach((p: unknown, i) => {
    if (!isRecord(p)) return void errors.push(`Person ${i + 1}: ogiltig.`);
    const firstName = text(p["firstName"]);
    const lastName = text(p["lastName"]);
    const email = text(p["email"]);
    const phone = formatPhone(text(p["phone"]));
    const guardianName = text(p["guardianName"]);
    // A phone number or an e-mail address: a number is kept in the same form as `phone`, anything else as typed.
    const guardianContact = formatPhone(text(p["guardianContact"]));
    const who = `${firstName || `Person ${i + 1}`} ${lastName}`.trim().slice(0, 80);
    const fail = (message: string): void => void errors.push(`${who}: ${message}`);

    if (!firstName || !lastName) fail("för- och efternamn krävs.");
    if ([firstName, lastName, email, phone, guardianName, guardianContact].some((value) => value.length > MAX_TEXT)) fail("ett fält är för långt.");

    const pnr = parsePersonnummer(text(p["personnummer"]));
    if (!pnr || pnr.birthYear > club.season) fail("giltigt personnummer krävs (ÅÅÅÅMMDD-NNNN).");
    else if (seen.has(pnr.digits)) fail("samma personnummer finns två gånger.");
    else if (isMinor(pnr.birthYear, club.season) && (!guardianName || !guardianContact)) fail("målsman (namn och kontakt) krävs för den som är under 18.");
    const refusal = pnr && pnr.birthYear <= club.season ? planAgeRefusal(plan, pnr.birthYear, club.season) : null;
    if (refusal) fail(refusal);
    if (pnr) seen.add(pnr.digits);

    if (i === 0 && !email) fail("huvudkontakten behöver e-post.");
    // From 18 the clubhouse key needs an address of one's own. Under 18 it goes to the one who signs up.
    if (i > 0 && !email && pnr && !isMinor(pnr.birthYear, club.season)) {
      fail("e-post krävs från 18 år. Nyckeln till klubbhuset skickas dit.");
    }
    if (email && !EMAIL.test(email)) fail("e-postadressen ser inte giltig ut.");
    if (i === 0 && !phone) fail("huvudkontakten behöver mobilnummer.");
    if (phone && !PHONE.test(phone)) fail("mobilnumret ser inte giltigt ut.");

    const groups = p["paddlingGroups"] ?? [];
    if (!Array.isArray(groups) || !groups.every((g): g is string => typeof g === "string" && PADDLING_GROUPS.some((known) => known.code === g))) return void fail("okänd paddlingsgrupp.");
    if (p["wantsPaddling"] === true && groups.length === 0) fail("välj minst en paddlingsgrupp.");

    if (pnr) {
      people.push({
        firstName,
        lastName,
        birthYear: pnr.birthYear,
        personnummer: pnr.digits,
        email: email || null,
        phone: phone || null,
        gym: p["gym"] === true,
        tavlingslicens: p["tavlingslicens"] === true,
        paddlingGroups: p["wantsPaddling"] === true ? [...new Set(groups)] : [],
        guardianName: guardianName || null,
        guardianContact: guardianContact || null,
      });
    }
  });

  return errors.length > 0 ? { ok: false, errors } : { ok: true, signup: { plan, people } };
}

/**
 * The write path: limits, checks and prices, then the club's checkout (src/checkout.ts) takes it on.
 * Nothing a visitor sends is ever a price.
 */
export async function signup(deps: Deps, body: unknown, clientIp: string): Promise<Reply> {
  const { club, limiter } = deps;
  const now = deps.now();

  // Before any other work, and both limits: one address behind a shared clubhouse network, one
  // script rotating addresses. Neither is enough alone.
  const firstEmail = isRecord(body) && Array.isArray(body["people"]) && isRecord(body["people"][0]) ? text(body["people"][0]["email"]).toLowerCase() : "";
  const allowed = (await limiter.consume(`signup-ip:${clientIp}`)) && (!firstEmail || (await limiter.consume(`signup-email:${firstEmail}`)));
  if (!allowed) return { status: 429, body: { errors: ["För många anmälningsförsök. Vänta en stund och försök igen."] } };

  const month = signupMonth(club.season, now);
  if (month === null) return closed(club);

  const checked = validateSignup(club, body);
  if (!checked.ok) return { status: 400, body: { errors: checked.errors } };
  const { plan, people } = checked.signup;
  const primaryEmail = people[0]?.email;
  if (!primaryEmail) return { status: 400, body: { errors: ["Huvudkontakten behöver e-post."] } };

  const lines = feeLines(club, plan, people);
  return checkoutOf(deps).start(deps, { plan, people, lines, month, primaryEmail, payLater: isRecord(body) && body["payLater"] === true, now });
}

/**
 * Unpaid households are kept four days. A Stripe checkout expires within 24 hours, but Stripe
 * delivers a webhook again for up to three days: a payment made just before the checkout expired,
 * while this service was down, can arrive that late, and must find its household. Anything later
 * finds none, and the webhook alerts a human.
 */
export const UNPAID_KEPT_MS = 4 * 24 * 3_600_000;
export const purgeAbandoned = ({ registry, now }: Deps): Promise<number> => registry.purgeUnpaid(new Date(now().getTime() - UNPAID_KEPT_MS));
