import assert from "node:assert/strict";
import { createHmac, createVerify, generateKeyPairSync, randomBytes } from "node:crypto";
import { mock, test } from "node:test";

import { idrottsarenanPending } from "../src/adapters/idrottsarenan.ts";
import { memoryDoor, memoryFederation, memoryIntake, memoryLimiter, memoryLogger, memoryMailer, memoryOutbox, memoryPayments, memoryRegistry } from "../src/adapters/memory.ts";
import { rowsOf, SHEET_COLUMNS, sheetsIntake } from "../src/adapters/sheets.ts";
import { parakeyDoor } from "../src/adapters/parakey.ts";
import { STRIPE_API_VERSION, stripePayments, verifySignature } from "../src/adapters/stripe.ts";
import type pg from "pg";
import { connection, payment } from "../src/worker.ts";
import type { Deps } from "../src/deps.ts";
import { handle } from "../src/http.ts";
import { consoleLogger, scrub } from "../src/log.ts";
import { drainMail } from "../src/mail.ts";
import { otlpLogger } from "../src/adapters/otlp.ts";
import { deliver, exportPending, retryDelayMs } from "../src/outbox.ts";
import { aesGcmSealer, parsePersonnummer } from "../src/pnr.ts";
import { InvalidSignature } from "../src/ports.ts";
import type { DoorAccess, GrantResult, PaidEvent } from "../src/ports.ts";
import { assertClub, feeLines, planAgeRefusal, seasonOnSale, signupMonth } from "../src/pricing.ts";
import { clubConfig, PADDLING_GROUPS, paddlingGroupNames } from "../src/club.ts";
import type { ClubConfig } from "../src/pricing.ts";
import { bankSwish, checkoutOf, payLaterBy, stripe } from "../src/checkout.ts";
import { GRANT_BUDGET_MS, keyNameForAddress } from "../src/locks.ts";
import { formatPhone, purgeAbandoned, validateSignup } from "../src/signup.ts";

// ---------- Fixtures ----------

const SITE = "https://www.flodaforsfarare.se";

// Test figures: the fees as the club's, the gym price chosen so the sums stay round.
const CLUB: ClubConfig = assertClub({
  slug: "floda-forsfarare",
  name: "Floda Forsfarare",
  season: 2026,
  siteOrigin: SITE,
  formPath: "/foreningen/bli-medlem-i-floda-forsfarare/",
  thanksPath: "/foreningen/bli-medlem-i-floda-forsfarare/klart/",
  plans: [
    { code: "senior", name: "Vuxen", priceKr: 450, household: false, gymBand: "adult" },
    { code: "pensionar", name: "Pensionär", priceKr: 300, household: false, gymBand: "pensioner" },
    { code: "familj", name: "Familj", priceKr: 600, household: true, gymBand: "adult" },
  ],
  gymAdultKr: 400,
  juniorPct: 50,
  pensionerPct: 50,
  freeGymUnderAge: 12,
  stadgarUrl: null,
  privacyUrl: `${SITE}/integritet/`,
});

/**
 * A personnummer with a correct check digit. Tests take theirs from Skatteverket's list of test
 * numbers, apart from a samordningsnummer and dates that cannot be issued. A test person's phone
 * number comes from the range PTS keeps for fiction (070-174 06 05 to 99); the formatPhone tests
 * also use other numbers, belonging to no test person, to show how a number may be written.
 */
function pnr(yyyymmdd: string, serial: string): string {
  const nine = yyyymmdd.slice(2) + serial;
  let sum = 0;
  for (let i = 0; i < nine.length; i++) {
    const n = Number(nine[i]) * (i % 2 === 0 ? 2 : 1);
    sum += n > 9 ? n - 9 : n;
  }
  return `${yyyymmdd}-${serial}${(10 - (sum % 10)) % 10}`;
}

const NILS = pnr("19850314", "239");
const MAJA = pnr("20120607", "238");
const OLLE = pnr("20170102", "238");

const person = (over: Record<string, unknown>): Record<string, unknown> => ({
  firstName: "Nils",
  lastName: "Svensson",
  personnummer: NILS,
  email: "nils@example.se",
  phone: "070-174 06 05",
  gym: false,
  tavlingslicens: false,
  wantsPaddling: false,
  paddlingGroups: [],
  guardianName: "",
  guardianContact: "",
  ...over,
});

const family = (): Record<string, unknown> => ({
  slug: CLUB.slug,
  planCode: "familj",
  stadgarConsent: true,
  stadningConsent: true,
  people: [
    person({ gym: true }),
    person({ firstName: "Maja", personnummer: MAJA, email: "maja@example.se", gym: true, wantsPaddling: true, paddlingGroups: ["strommare"], guardianName: "Nils Svensson", guardianContact: "070-174 06 06" }),
    person({ firstName: "Olle", personnummer: OLLE, email: "olle@example.se", gym: true, guardianName: "Nils Svensson", guardianContact: "070-174 06 06" }),
  ],
});

function world(at = "2026-11-13T12:00:00Z", over: Partial<Deps> = {}) {
  const registry = memoryRegistry();
  const payments = memoryPayments();
  const door = memoryDoor();
  const outbox = memoryOutbox();
  const mailer = memoryMailer();
  const alerts: string[] = [];
  const logger = memoryLogger();
  let ids = 0;
  const clock = { now: new Date(at) };
  const deps: Deps = {
    club: CLUB,
    manual: null,
    payments,
    door,
    registry,
    federation: idrottsarenanPending,
    outbox,
    mailer,
    sealer: aesGcmSealer(randomBytes(32)),
    limiter: memoryLimiter(100),
    now: () => clock.now,
    newId: () => `id-${++ids}`,
    log: logger.log,
    alert: async (subject, detail) => void alerts.push(`${subject}: ${detail}`),
    ...over,
  };
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> =>
    handle(deps, new Request(`https://api.example${path}`, { method, headers, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) }), "203.0.113.7");
  const pay = (event: Partial<PaidEvent>): Promise<Response> =>
    call("POST", "/api/stripe/webhook", { eventId: "evt_1", checkoutId: "cs_id-1", householdId: "id-1", amountKr: 1400, live: false, ...event }, { "stripe-signature": "signed" });
  return { deps, registry, payments, door, outbox, mailer, alerts, logs: logger.lines, clock, call, pay };
}

/** The key memoryDoor makes for an address in the 2026 season: named after the address, in both flows. */
const keyFor = (address: string): string => `key-2026-${keyNameForAddress(address)}`;

const errorsOf = async (response: Response): Promise<string[]> => ((await response.json()) as { errors: string[] }).errors;

// ---------- Personnummer ----------

test("a personnummer is read strictly", () => {
  // Two published examples, to anchor the helper above against something it did not compute.
  assert.deepEqual(parsePersonnummer("19120211-9150"), { digits: "191202119150", birthYear: 1912 });
  assert.deepEqual(parsePersonnummer("198112282390"), { digits: "198112282390", birthYear: 1981 });
  assert.equal(parsePersonnummer(NILS)?.birthYear, 1985);

  assert.equal(parsePersonnummer("19120211-9151"), null, "wrong check digit");
  assert.equal(parsePersonnummer("120211-9150"), null, "ten digits do not say which century");
  assert.equal(parsePersonnummer(pnr("20230230", "123")), null, "30 February");
  assert.notEqual(parsePersonnummer(pnr("19850374", "239")), null, "samordningsnummer: day plus 60");
  assert.equal(parsePersonnummer("19120211-9150 or 1=1"), null);
});

test("a sealed personnummer opens only with its key and on its own row", () => {
  const sealer = aesGcmSealer(randomBytes(32));
  const sealed = sealer.seal("191202119150", "person-1");
  assert.ok(!sealed.includes("119150"), "the stored value shows no digits");
  assert.notEqual(sealer.seal("191202119150", "person-1"), sealed, "a fresh nonce every time");
  assert.equal(sealer.open(sealed, "person-1"), "191202119150");
  assert.throws(() => sealer.open(sealed, "person-2"), "moved to another row");
  assert.throws(() => aesGcmSealer(randomBytes(32)).open(sealed, "person-1"), "another key");
  assert.throws(() => aesGcmSealer(randomBytes(16)), /32 bytes/);
});

// ---------- Pricing ----------

test("the month is the Swedish one, and the season decides whether anything is sold", () => {
  assert.equal(signupMonth(2026, new Date("2026-11-13T12:00:00Z")), 11);
  assert.equal(signupMonth(2026, new Date("2026-10-31T23:30:00Z")), 11, "already November in Stockholm");
  assert.equal(signupMonth(2027, new Date("2026-12-13T12:00:00Z")), 1, "next season sold in December is a January signup");
  assert.equal(signupMonth(2026, new Date("2027-01-01T12:00:00Z")), null, "the season is over");
});

test("the next season goes on sale on 1 December, Swedish time", async () => {
  assert.equal(seasonOnSale(new Date("2026-11-30T22:59:00Z")), 2026, "still 30 November in Stockholm");
  assert.equal(seasonOnSale(new Date("2026-11-30T23:00:00Z")), 2027, "already 1 December in Stockholm");
  assert.equal(seasonOnSale(new Date("2026-12-31T22:59:00Z")), 2027);
  assert.equal(seasonOnSale(new Date("2026-12-31T23:00:00Z")), 2027, "1 January: the same season, now the calendar year");
  assert.equal(seasonOnSale(new Date("2027-11-30T12:00:00Z")), 2027);

  // The club as deployed, on 1 December: next year's season, its gym price, and a key to its end.
  const club = clubConfig(SITE, new Date("2026-12-01T08:00:00Z"));
  const { call } = world("2026-12-01T08:00:00Z", { club });
  const offer = (await (await call("GET", "/api/g/floda-forsfarare/offer")).json()) as Record<string, unknown>;
  // The board's gym prices (2026-12-02): pensioners pay as adults.
  assert.deepEqual([offer["season"], offer["open"], offer["gymKr"]], [2027, true, { adult: 800, junior: 400, pensioner: 800 }]);
});

test("gym access is priced by age first, then by the plan", () => {
  const who = (birthYear: number) => ({ firstName: "A", lastName: "B", birthYear, gym: true, tavlingslicens: false });
  const amounts = (code: string, birthYear: number): number[] => feeLines(CLUB, CLUB.plans.find((p) => p.code === code)!, [who(birthYear)]).map((l) => l.amountKr);
  assert.deepEqual(amounts("senior", 1985), [450, 400]);
  assert.deepEqual(amounts("pensionar", 1950), [300, 200]);
  assert.deepEqual(amounts("familj", 2012), [600, 200], "14 years old: junior whatever the plan");
  assert.deepEqual(amounts("familj", 2015), [600, 0], "11 years old: free");
  assert.deepEqual(amounts("familj", 2014), [600, 200], "12 years old: no longer free");
  assert.deepEqual(amounts("familj", 0), [600, 400], "an unknown birth year is priced as an adult");
});

test("a configuration that could misprice is refused", () => {
  assert.throws(() => assertClub({ ...CLUB, gymAdultKr: 399.5 }), /gym price/);
  assert.throws(() => assertClub({ ...CLUB, gymAdultKr: -1 }), /gym price/);
  assert.throws(() => assertClub({ ...CLUB, siteOrigin: `${SITE}/` }), /origin/);
  assert.throws(() => assertClub({ ...CLUB, juniorPct: 150 }), /discount/);
});

// ---------- Offer and quote ----------

test("the offer and the quote match the site's contract", async () => {
  const { call } = world();
  const offer = (await (await call("GET", "/api/g/floda-forsfarare/offer")).json()) as Record<string, unknown>;
  assert.deepEqual(offer["gymKr"], { adult: 400, junior: 200, pensioner: 200 });
  assert.equal(offer["open"], true);
  assert.deepEqual((offer["plans"] as unknown[])[2], { code: "familj", name: "Familj", priceKr: 600, household: true, bornFrom: null, bornUntil: null });

  const draft = { planCode: "familj", people: [{ firstName: "Nils", lastName: "Svensson", birthYear: 1985, gym: true }, { firstName: "", lastName: "", birthYear: 0, gym: false }] };
  const quote = await (await call("POST", "/api/g/floda-forsfarare/quote", draft)).json();
  assert.deepEqual(quote, { lines: [{ label: "Medlemskap Familj (säsong 2026)", amountKr: 600 }, { label: "Gymaccess Nils Svensson (vuxen)", amountKr: 400 }], totalKr: 1000 });

  assert.equal((await call("POST", "/api/g/floda-forsfarare/quote", { planCode: "nope", people: [] })).status, 400);
  assert.equal((await call("POST", "/api/g/floda-forsfarare/quote", "{not json")).status, 400);
  assert.equal((await call("GET", "/api/g/another-club/offer")).status, 404);
});

test("Junior is for those who turn at most 19 in the season, Pensionär for those who turn 65 or more", async () => {
  // The club's own plans, as deployed: the numbers are the board's.
  const club = clubConfig(SITE, new Date("2026-11-13T12:00:00Z"));
  const plan = (code: string) => club.plans.find((p) => p.code === code)!;
  const { call } = world(undefined, { club });
  const plans = ((await (await call("GET", "/api/g/floda-forsfarare/offer")).json()) as { plans: Record<string, unknown>[] }).plans;
  assert.deepEqual(plans.map((p) => [p["code"], p["bornFrom"], p["bornUntil"]]), [["senior", null, null], ["junior", 2007, null], ["pensionar", null, 1961], ["familj", null, null]]);

  assert.equal(planAgeRefusal(plan("junior"), 2007, 2026), null, "turns 19 in 2026");
  assert.equal(planAgeRefusal(plan("junior"), 2006, 2026), "Junior gäller den som fyller högst 19 år under 2026, alltså född 2007 eller senare.");
  assert.equal(planAgeRefusal(plan("pensionar"), 1961, 2026), null, "turns 65 in 2026");
  assert.equal(planAgeRefusal(plan("pensionar"), 1962, 2026), "Pensionär gäller den som fyller minst 65 år under 2026, alltså född 1961 eller tidigare.");
  assert.equal(planAgeRefusal(plan("senior"), 2015, 2026), null, "no limit on Vuxen");

  // Signing up as a junior with an adult's personnummer is refused, by the check that counts.
  const adultAsJunior = validateSignup(club, { ...family(), planCode: "junior", people: [person({})] });
  assert.deepEqual(adultAsJunior.ok ? [] : adultAsJunior.errors, ["Nils Svensson: Junior gäller den som fyller högst 19 år under 2026, alltså född 2007 eller senare."]);
  const junior = validateSignup(club, { ...family(), planCode: "junior", people: [person({ personnummer: pnr("20070101", "239"), guardianName: "Nils Svensson", guardianContact: "070-174 06 06" })] });
  assert.equal(junior.ok, true, "born 2007 may");

  assert.throws(() => assertClub({ ...club, plans: [{ ...plan("junior"), ages: { min: 20, max: 19 } }] }), /least first/);
  assert.throws(() => assertClub({ ...club, plans: [{ ...plan("junior"), ages: {} }] }), /least first/);
});

test("only the club's site gets CORS headers", async () => {
  const { call } = world();
  const own = await call("OPTIONS", "/api/signup", undefined, { origin: SITE });
  assert.equal(own.status, 204);
  assert.equal(own.headers.get("access-control-allow-origin"), SITE);
  const other = await call("GET", "/api/g/floda-forsfarare/offer", undefined, { origin: "https://evil.example" });
  assert.equal(other.headers.get("access-control-allow-origin"), null);
});

// ---------- Signup ----------

test("a signup is validated like the form, plus the personnummer", () => {
  const errors = (body: Record<string, unknown>): string[] => {
    const result = validateSignup(CLUB, body);
    return result.ok ? [] : result.errors;
  };
  assert.deepEqual(errors(family()), []);
  assert.match(errors({ ...family(), planCode: "senior" }).join(), /gäller en person/);
  assert.match(errors({ ...family(), stadgarConsent: false }).join(), /stadgarna/);
  assert.match(errors({ ...family(), people: "abc" }).join(), /lista/);
  assert.match(errors({ ...family(), people: [person({ personnummer: "850314-2390" })] }).join(), /personnummer/);
  assert.match(errors({ ...family(), people: [person({}), person({ firstName: "Tvilling" })] }).join(), /två gånger/);
  assert.match(errors({ ...family(), people: [person({}), person({ firstName: "Maja", personnummer: MAJA })] }).join(), /målsman/);
  assert.match(errors({ ...family(), people: [person({ email: "" })] }).join(), /huvudkontakten/);
  for (const gym of [true, false]) {
    const stina = person({ firstName: "Stina", personnummer: pnr("19900101", "238"), email: "", gym });
    assert.deepEqual(errors({ ...family(), people: [person({}), stina] }), ["Stina Svensson: e-post krävs från 18 år. Nyckeln till klubbhuset skickas dit."], `from 18 an address of one's own, gym ${gym}`);
    const maja = person({ firstName: "Maja", personnummer: MAJA, email: "", gym, guardianName: "Nils Svensson", guardianContact: "070" });
    assert.deepEqual(errors({ ...family(), people: [person({}), maja] }), [], `under 18: the key goes to the one who signs up, gym ${gym}`);
  }
  assert.match(errors({ ...family(), people: [person({ wantsPaddling: true })] }).join(), /paddlingsgrupp/);
  assert.match(errors({ ...family(), people: [person({ paddlingGroups: ["simning"] })] }).join(), /okänd paddlingsgrupp/);
  assert.match(errors({ ...family(), people: [person({ wantsPaddling: true, paddlingGroups: ["nyborjargrupp"] })] }).join(), /okänd paddlingsgrupp/, "the groups before 2026-12-03 are gone");
  assert.deepEqual(errors({ ...family(), people: [person({ wantsPaddling: true, paddlingGroups: PADDLING_GROUPS.map((g) => g.code) })] }), [], "every group the club has");
  assert.match(errors({ ...family(), people: Array.from({ length: 9 }, () => person({})) }).join(), /Max 8/);
  assert.match(errors({ ...family(), people: [null] }).join(), /ogiltig/);
});

test("a signup prices on the server, seals the personnummer and stays unpaid", async () => {
  const { call, registry, payments, deps } = world();
  // The client claims everything is free and that a child is an adult; none of it is read.
  const body = { ...family(), totalKr: 0, lines: [], people: (family()["people"] as Record<string, unknown>[]).map((p) => ({ ...p, birthYear: 1970, priceKr: 0 })) };
  const response = await call("POST", "/api/signup", body, { origin: SITE });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { url: "https://checkout.stripe.com/c/pay/cs_id-1", totalKr: 1200 });
  assert.equal(response.headers.get("access-control-allow-origin"), SITE);

  const household = await registry.household("id-1");
  assert.ok(household);
  assert.equal(household.paid, false);
  assert.deepEqual(household.people.map((p) => [p.firstName, p.birthYear, p.gym?.priceKr, p.gym?.status]), [["Nils", 1985, 400, "pending"], ["Maja", 2012, 200, "pending"], ["Olle", 2017, 0, "pending"]]);
  assert.deepEqual(household.people[1]?.paddlingGroups, ["strommare"], "the registry keeps the code");

  const stored = JSON.stringify(household);
  for (const secret of [NILS, MAJA, OLLE]) assert.ok(!stored.includes(secret.replace("-", "")) && !stored.includes(secret), "no personnummer in the clear");
  assert.equal(deps.sealer.open(household.people[1]!.personnummerSealed, household.people[1]!.id), MAJA.replace("-", ""));

  const checkout = payments.checkouts[0];
  assert.ok(checkout);
  assert.deepEqual(checkout.lines.map((l) => l.amountKr), [600, 400, 200], "a 0 kr line is not sent to the checkout");
  assert.equal(checkout.successUrl, `${SITE}/foreningen/bli-medlem-i-floda-forsfarare/klart/`);
  assert.equal(checkout.cancelUrl, `${SITE}/foreningen/bli-medlem-i-floda-forsfarare/?avbruten=1#anmalan`);
  assert.ok(!JSON.stringify(checkout).includes("1985"), "the payment provider is told nothing about birth dates");
});

test("a signup is refused when closed, for another club, over the limit or too large", async () => {
  assert.equal((await world("2027-02-01T12:00:00Z").call("POST", "/api/signup", family())).status, 409);
  assert.equal((await world().call("POST", "/api/signup", { ...family(), slug: "another-club" })).status, 404);
  assert.equal((await world().call("POST", "/api/signup", "x".repeat(70_000))).status, 413);

  const limited = world(undefined, { limiter: memoryLimiter(1) });
  assert.equal((await limited.call("POST", "/api/signup", { ...family(), stadgarConsent: false })).status, 400);
  assert.equal((await limited.call("POST", "/api/signup", family())).status, 429);
});

test("a payment provider failure leaves no rows behind", async () => {
  const { call, registry } = world(undefined, { payments: memoryPayments({ fail: true }) });
  const response = await call("POST", "/api/signup", family());
  assert.equal(response.status, 502);
  assert.match((await errorsOf(response)).join(), /Betalningen kunde inte startas/);
  assert.equal(await registry.household("id-1"), null);
});

test("abandoned signups are purged, paid ones are kept", async () => {
  const w = world("2026-11-10T12:00:00Z");
  await w.call("POST", "/api/signup", family());
  await w.call("POST", "/api/signup", { ...family(), planCode: "senior", people: [person({ email: "someone@example.se" })] });
  await w.pay({});
  w.clock.now = new Date("2026-11-11T12:00:00Z");
  assert.equal(await purgeAbandoned(w.deps), 0, "a day old: the checkout may still be open");
  w.clock.now = new Date("2026-11-13T12:00:00Z");
  assert.equal(await purgeAbandoned(w.deps), 0, "three days old: Stripe may still deliver a payment made before the checkout expired");
  w.clock.now = new Date("2026-11-14T12:00:01Z");
  assert.equal(await purgeAbandoned(w.deps), 1);
  assert.ok(await w.registry.household("id-1"), "the paid household is still there");
});

// ---------- Payment ----------

test("payment makes the member: paid, doors, receipt and the federation queue", async () => {
  const { deps, call, pay, registry, door, mailer, alerts } = world();
  await call("POST", "/api/signup", family());
  const response = await pay({ amountKr: 1200 });
  assert.deepEqual(await response.json(), { received: true });

  const household = await registry.household("id-1");
  assert.equal(household?.paid, true);
  assert.deepEqual(household?.people.map((p) => p.doorKeyId), [keyFor("nils@example.se"), keyFor("maja@example.se"), keyFor("olle@example.se")]);
  assert.deepEqual(door.grants, ["nils@example.se", "maja@example.se", "olle@example.se"]);
  assert.equal(mailer.sent.length, 0, "queued, not sent");
  await drainMail(deps);
  assert.equal(mailer.sent.length, 1);
  assert.equal(mailer.sent[0]?.subject, "Kvitto: medlemskap i Floda Forsfarare 2026");
  assert.equal(mailer.sent[0]?.to, "nils@example.se");
  assert.match(mailer.sent[0]?.text ?? "", /Summa: 1200 kr/);
  assert.ok(!JSON.stringify(mailer.sent).includes(NILS.slice(0, 8)), "no personnummer in the receipt");
  assert.equal((await registry.outbox(null, 100)).length, 3);
  assert.deepEqual(alerts, []);
});

test("a replayed payment records nothing twice", async () => {
  const { deps, call, pay, registry, door, mailer } = world();
  await call("POST", "/api/signup", family());
  await pay({ amountKr: 1200 });
  const replay = await pay({ amountKr: 1200, eventId: "evt_2" });
  assert.deepEqual(await replay.json(), { received: true, replay: true });
  assert.equal(door.grants.length, 3, "nobody is keyed twice");
  await drainMail(deps);
  assert.equal(mailer.sent.length, 1, "one receipt");
  assert.equal((await registry.outbox(null, 100)).length, 3);
});

test("a webhook that is unsigned, unknown or from the wrong mode changes nothing", async () => {
  const { call, pay, registry, alerts } = world();
  await call("POST", "/api/signup", family());
  assert.equal((await call("POST", "/api/stripe/webhook", { householdId: "id-1" }, { "stripe-signature": "forged" })).status, 400);
  assert.deepEqual(await (await pay({ live: true })).json(), { received: true, ignored: "livemode mismatch" });
  assert.equal((await registry.household("id-1"))?.paid, false);

  assert.equal((await pay({ householdId: "nobody" })).status, 200, "answered 200 so the provider stops retrying");
  assert.match(alerts.join(), /UNRECORDED/);
  assert.equal((await call("GET", "/api/stripe/webhook")).status, 405);
});

test("a door that fails does not fail the payment, and is finished by a replay", async () => {
  const broken = memoryDoor({ ok: false, skipped: false, error: "Parakey create 500" });
  const w = world(undefined, { door: broken });
  await w.call("POST", "/api/signup", family());
  assert.equal((await w.pay({ amountKr: 1200 })).status, 200);
  const household = await w.registry.household("id-1");
  assert.equal(household?.paid, true);
  assert.equal(household?.people[0]?.doorError, "Parakey create 500");
  assert.equal(w.alerts.filter((a) => a.startsWith("A clubhouse key could not be created")).length, 3);
  await drainMail(w.deps);
  assert.equal(w.mailer.sent.length, 1, "the receipt is still sent");

  const mended = memoryDoor();
  await handle({ ...w.deps, door: mended }, new Request("https://api.example/api/stripe/webhook", { method: "POST", headers: { "stripe-signature": "signed" }, body: JSON.stringify({ eventId: "evt_1", checkoutId: "cs_id-1", householdId: "id-1", amountKr: 1200, live: false }) }), "");
  assert.equal((await w.registry.household("id-1"))?.people[0]?.doorKeyId, keyFor("nils@example.se"));
});

test("a paid amount that differs from the signup is reported", async () => {
  const { call, pay, alerts } = world();
  await call("POST", "/api/signup", family());
  await pay({ amountKr: 100 });
  assert.match(alerts.join(), /expected 1200 kr.*paid 100 kr/);
});

// ---------- The federation outbox ----------

test("the outbox retries with backoff until the federation accepts", async () => {
  const w = world();
  await w.call("POST", "/api/signup", family());
  await w.pay({ amountKr: 1200 });

  assert.deepEqual(await deliver(w.deps), { delivered: 0, retried: 3, failed: 0 }, "no API access yet: everything waits");
  assert.deepEqual(await deliver(w.deps), { delivered: 0, retried: 0, failed: 0 }, "not due again yet");

  const federation = memoryFederation((m) => (m.firstName === "Olle" ? { ok: false, retry: false, error: "guardian missing" } : { ok: true, ref: `rf-${m.firstName}` }));
  w.clock.now = new Date(w.clock.now.getTime() + retryDelayMs(0));
  assert.deepEqual(await deliver({ ...w.deps, federation }), { delivered: 2, retried: 0, failed: 1 });
  assert.deepEqual(federation.received.map((m) => m.personnummer), [NILS, MAJA, OLLE].map((p) => p.replace("-", "")), "opened only on the way out");
  assert.equal((await w.registry.outbox(null, 100)).length, 0);
  assert.match(w.alerts.join(), /The federation refused a member.*guardian missing/);
  assert.ok(!w.alerts.join().includes(OLLE.replace("-", "")), "no personnummer in an alert");

  assert.equal(retryDelayMs(0), 5 * 60_000);
  assert.equal(retryDelayMs(3), 40 * 60_000);
  assert.equal(retryDelayMs(40), 24 * 3_600_000);
});

test("an adapter that throws does not lose the entry", async () => {
  const w = world();
  await w.call("POST", "/api/signup", family());
  await w.pay({ amountKr: 1200 });
  const federation = { upsertMember: () => Promise.reject(new Error("socket hang up")) };
  assert.deepEqual(await deliver({ ...w.deps, federation }), { delivered: 0, retried: 3, failed: 0 });
  assert.equal((await w.registry.outbox(null, 100))[0]?.lastError, "socket hang up");
});

test("the board can drain the queue as a file", async () => {
  const w = world();
  await w.call("POST", "/api/signup", { ...family(), people: [person({ firstName: "=cmd()", lastName: 'Svensson; "Jr"' })] });
  await w.pay({ amountKr: 600 });
  const { csv, count } = await exportPending(w.deps);
  assert.equal(count, 1);
  assert.equal(csv, `personnummer;fornamn;efternamn;epost;malsman;malsman_kontakt;sasong\n${NILS.replace("-", "")};'=cmd();"Svensson; ""Jr""";nils@example.se;;;2026\n`);
  assert.deepEqual(await exportPending(w.deps), { csv: "personnummer;fornamn;efternamn;epost;malsman;malsman_kontakt;sasong\n", count: 0, unreadable: 0 }, "exported once");
});

// ---------- Stripe adapter ----------

const sign = (body: string, secret: string, at: Date): string => `t=${Math.floor(at.getTime() / 1000)},v1=${createHmac("sha256", secret).update(`${Math.floor(at.getTime() / 1000)}.${body}`).digest("hex")}`;

test("a Stripe signature is checked against the raw body, the secret and the clock", () => {
  const now = new Date("2026-11-13T12:00:00Z");
  const body = '{"id":"evt_1"}';
  const header = sign(body, "whsec_test", now);
  verifySignature(body, header, "whsec_test", now);
  verifySignature(body, `${header},v0=ignored,v1=${"0".repeat(64)}`, "whsec_test", now);
  assert.throws(() => verifySignature(`${body} `, header, "whsec_test", now), InvalidSignature);
  assert.throws(() => verifySignature(body, header, "whsec_other", now), InvalidSignature);
  assert.throws(() => verifySignature(body, header, "whsec_test", new Date(now.getTime() + 301_000)), InvalidSignature, "a replayed old delivery");
  assert.throws(() => verifySignature(body, "", "whsec_test", now), InvalidSignature);
  assert.throws(() => verifySignature(body, "t=abc,v1=zz", "whsec_test", now), InvalidSignature);
});

test("the Stripe adapter asks for the checkout it was given and reads only paid sessions", async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  const fake = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), init: init ?? {} });
    return Response.json({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" });
  }) as typeof fetch;
  const stripe = stripePayments({ secretKey: "sk_test_abc", webhookSecret: "whsec_test", fetch: fake });
  assert.equal(stripe.live, false);
  assert.equal(stripePayments({ secretKey: "sk_live_abc", webhookSecret: "w" }).live, true);
  assert.throws(() => stripePayments({ secretKey: "pk_test_abc", webhookSecret: "w" }), /secret key/);

  const checkout = await stripe.createCheckout({ householdId: "h1", lines: [{ label: "Medlemskap Vuxen (säsong 2026)", amountKr: 450 }], email: "nils@example.se", successUrl: `${SITE}/klart/`, cancelUrl: `${SITE}/form/` });
  assert.deepEqual(checkout, { id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" });
  const form = sent[0]?.init.body as URLSearchParams;
  assert.equal(sent[0]?.url, "https://api.stripe.com/v1/checkout/sessions");
  assert.equal(form.get("line_items[0][price_data][unit_amount]"), "45000", "kronor become öre");
  assert.equal(form.get("line_items[0][price_data][currency]"), "sek");
  assert.equal(form.get("metadata[household_id]"), "h1");
  assert.equal((sent[0]?.init.headers as Record<string, string>)["Idempotency-Key"], "checkout-h1");
  assert.equal((sent[0]?.init.headers as Record<string, string>)["Stripe-Version"], STRIPE_API_VERSION);

  const now = new Date("2026-11-13T12:00:00Z");
  const event = (over: Record<string, unknown>, type = "checkout.session.completed"): PaidEvent | null => {
    const body = JSON.stringify({ id: "evt_1", type, livemode: false, data: { object: { id: "cs_test_1", payment_status: "paid", amount_total: 45000, currency: "sek", metadata: { household_id: "h1" }, ...over } } });
    return stripe.paidEvent(body, sign(body, "whsec_test", now), now);
  };
  assert.deepEqual(event({}), { eventId: "evt_1", checkoutId: "cs_test_1", householdId: "h1", amountKr: 450, live: false });
  assert.equal(event({ payment_status: "unpaid" }), null, "completed but not paid yet");
  assert.equal(event({ currency: "eur" }), null);
  assert.equal(event({ metadata: {} }), null);
  assert.equal(event({}, "payment_intent.succeeded"), null);
  assert.throws(() => stripe.paidEvent("{}", "t=1,v1=00", now), InvalidSignature);
});

// ---------- Parakey adapter ----------

function parakey(script: (method: string, path: string) => { status: number; json?: unknown }, allowedEmails: readonly string[] | "everyone" = "everyone") {
  const calls: string[] = [];
  const bodies: unknown[] = [];
  const fake = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).replace("https://parakey.example", "");
    calls.push(`${init?.method} ${path.split("?")[0]}`);
    if (init?.body) bodies.push(JSON.parse(String(init.body)));
    assert.equal((init?.headers as Record<string, string>)["Access-Token"], "secret-token");
    const { status, json } = script(init?.method ?? "", path);
    return new Response(json === undefined ? null : JSON.stringify(json), { status });
  }) as typeof fetch;
  return { calls, bodies, door: parakeyDoor({ baseUrl: "https://parakey.example", token: "secret-token", domainId: "d1", accessId: "a1", clubSlug: "floda-forsfarare", allowedEmails, fetch: fake }) };
}

const KEY = { email: "nils@example.se", personId: "p1", season: 2026 };

test("Parakey: a refusal brings its reason only, and scrub masks an address quoted in it", async () => {
  const echo = parakey((method) =>
    method === "GET" ? { status: 200, json: [] } : { status: 409, json: { message: "user nils.svensson@example.se exists", user: { name: "Nils Svensson", phone: "070-174 06 06" } } },
  );
  const result = await echo.door.grant(KEY);
  assert.ok(!result.ok);
  assert.ok(!result.error.includes("Nils Svensson") && !result.error.includes("070-174"), "the account Parakey quotes stays out");
  assert.ok(!scrub(result.error).includes("nils.svens"), "the address in the reason is masked");
});

test("Parakey: a key is looked up before it is created, and never created twice", async () => {
  const fresh = parakey((method) => (method === "GET" ? { status: 200, json: [] } : { status: 201, json: { id: "k1" } }));
  assert.deepEqual(await fresh.door.grant(KEY), { ok: true, keyId: "k1" });
  assert.deepEqual(fresh.calls, ["GET /access-keys", "POST /access-keys/create"]);
  // No dates on the key: the season's access carries them, and Parakey refuses a key with its own.
  assert.deepEqual(fresh.bodies[0], {
    input: { access: { id: "a1" }, user: { email: "nils@example.se" }, aliasTag: "floda-forsfarare-2026-p1" },
    options: { sendPush: true },
  });

  const existing = parakey(() => ({ status: 200, json: { items: [{ id: "other", aliasTag: "floda-forsfarare-2025-p1" }, { id: "k7", aliasTag: "floda-forsfarare-2026-p1" }] } }));
  assert.deepEqual(await existing.door.grant(KEY), { ok: true, keyId: "k7" });
  assert.deepEqual(existing.calls, ["GET /access-keys"], "no create when this season's key exists");
});

test("Parakey: failures are reported, not thrown, and the allowlist stops test signups", async () => {
  const down = parakey((method) => (method === "GET" ? { status: 200, json: [] } : { status: 500 }));
  assert.deepEqual(await down.door.grant(KEY), { ok: false, skipped: false, error: "Parakey create 500" });
  assert.equal(down.calls.length, 4, "one retry, each with its own look-up");
  const refused = parakey((method) => (method === "GET" ? { status: 200, json: [] } : { status: 400, json: { message: "Forbidden to set a custom start/expiration date to a key with already set date restrictions" } }));
  assert.deepEqual(
    await refused.door.grant(KEY),
    { ok: false, skipped: false, error: "Parakey create 400: message=Forbidden to set a custom start/expiration date to a key with already set date restrictions" },
    "Parakey's reason comes along",
  );

  const guarded = parakey(() => ({ status: 200, json: [] }), ["board@example.se"]);
  assert.deepEqual(await guarded.door.grant(KEY), { ok: false, skipped: true, error: "skipped: not on the test-phase allowlist" });
  assert.deepEqual(guarded.calls, [], "Parakey is not called at all");

  const gone = parakey(() => ({ status: 404 }));
  assert.deepEqual(await gone.door.revoke("k1"), { ok: true }, "already gone is a success");
  assert.deepEqual(gone.calls, ["DELETE /access-keys/k1"]);
  assert.deepEqual(await parakey(() => ({ status: 500 })).door.revoke("k1"), { ok: false, error: "Parakey delete 500" });
});

// ---------- Logs ----------

test("logs tell the journey by ids and amounts, and never carry a person's details", async () => {
  // Outside systems that quote back what they were sent: the worst case for a log line.
  const door = memoryDoor({ ok: false, skipped: false, error: "Parakey refused nils@example.se" });
  const federation = memoryFederation((m) => ({ ok: false, retry: false, error: `invalid member ${m.personnummer} (${m.email})` }));
  const logger = memoryLogger();
  const w = world(undefined, { door, federation, log: logger.log, alert: async (subject, detail) => logger.log("error", "alert", { subject, detail }) });
  await w.call("POST", "/api/signup", family());
  await w.pay({ amountKr: 1200 });
  await deliver(w.deps);
  await exportPending(w.deps);

  const events = logger.lines.map((l) => (JSON.parse(l) as { event: string }).event);
  for (const event of ["request", "signup.created", "payment.recorded", "door.not_granted", "alert", "federation.delivery", "federation.exported"]) assert.ok(events.includes(event), `${event} is logged`);
  assert.match(logger.lines.join("\n"), /"event":"payment.recorded","householdId":"id-1","checkoutId":"cs_id-1","amountKr":1200,"replay":false/);
  assert.match(logger.lines.join("\n"), /"event":"request","method":"POST","path":"\/api\/signup","status":200/);

  const all = logger.lines.join("\n");
  for (const secret of [NILS, MAJA, OLLE].flatMap((p) => [p, p.replace("-", ""), p.slice(2)])) assert.ok(!all.includes(secret), "no personnummer in a log line");
  for (const secret of ["nils@example.se", "maja@example.se", "Svensson", "070-174 06 06", "46701740606"]) assert.ok(!all.includes(secret), `${secret} is not in a log line`);
  assert.match(all, /invalid member \[personnummer\] \(\[email\]\)/);
});

test("scrub masks a personnummer or email that crosses the 500 character cut", () => {
  assert.ok(!/\d{11}/.test(scrub("x".repeat(489) + "199001011234")));
  assert.ok(!scrub("x".repeat(489) + "19900101-1234").includes("19900101"));
  assert.ok(!scrub("x".repeat(484) + " anna.svensson@gmail.com").includes("anna"));
});


test("scrub stays cheap on a long run with no excluded characters", () => {
  const start = performance.now();
  scrub("a".repeat(64_000));
  assert.ok(performance.now() - start < 250);
});

test("scrub masks personnummer and email addresses, and leaves ids and amounts alone", () => {
  assert.equal(scrub("pnr 19850314-2393, 198503142393, 850314-2393 and 850314+2393"), "pnr [personnummer], [personnummer], [personnummer] and [personnummer]");
  assert.equal(scrub("to <nils.svensson+fff@example.se>, again"), "to <[email]>, again");
  const harmless = "household 3f2b1c4d-9a1e-4c7b-8d2f-0a1b2c3d4e5f paid 1200 kr at 2026-11-13T12:00:00.000Z, checkout cs_test_a1B2";
  assert.equal(scrub(harmless), harmless);
  assert.equal(scrub("x".repeat(2000)).length, 500);

  const lines: string[] = [];
  consoleLogger((text) => void lines.push(text))("warn", "note for nils@example.se", { detail: "pnr 198503142393", count: 2, gone: null });
  const { time, ...rest } = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
  assert.equal(typeof time, "string");
  assert.deepEqual(rest, { level: "warn", event: "note for [email]", detail: "pnr [personnummer]", count: 2, gone: null });
});

test("a request that throws is answered 500 and logged, not left hanging", async () => {
  const w = world();
  const broken = { ...w.registry, createHousehold: async () => { throw new Error("disk full while saving nils@example.se"); } };
  const response = await handle({ ...w.deps, registry: broken }, new Request("https://api.example/api/signup", { method: "POST", body: JSON.stringify(family()) }), "203.0.113.7");
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "internal error" });
  assert.match(w.logs.join("\n"), /"level":"error","event":"request.failed","method":"POST","path":"\/api\/signup","error":"disk full while saving \[email\]"/);
  assert.match(w.logs.join("\n"), /"level":"error","event":"request",.*"status":500/);
});

test("OTLP: records are batched into one signed request, and a dead endpoint costs nothing", async () => {
  const requests: { url: string; headers: Record<string, string>; body: unknown }[] = [];
  const stdout: string[] = [];
  let status = 200;
  const config = {
    endpoint: "https://otlp.example/otlp/", instanceId: "123456", token: "glc_secret", service: "fff-api", environment: "test", flushMs: 60_000,
    write: (text: string) => void stdout.push(text),
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) as unknown });
      if (status === 0) throw new Error("connect ECONNREFUSED");
      return new Response(null, { status });
    }) as typeof fetch,
  };
  const otlp = otlpLogger(config);
  otlp.log("info", "payment.recorded", { householdId: "h1", amountKr: 1200, replay: false, ratio: 0.5, gone: null });
  otlp.log("error", "alert", { detail: "refused 198503142393" });
  assert.equal(requests.length, 0, "nothing is sent per record");
  assert.equal(stdout.length, 2, "every record is on stdout at once");
  await otlp.flush();
  await otlp.flush();

  assert.equal(requests.length, 1, "one request for the batch, none for an empty one");
  assert.equal(requests[0]?.url, "https://otlp.example/otlp/v1/logs");
  assert.equal(requests[0]?.headers["Authorization"], `Basic ${Buffer.from("123456:glc_secret").toString("base64")}`);
  const sent = requests[0]?.body as { resourceLogs: { resource: { attributes: unknown[] }; scopeLogs: { logRecords: Record<string, unknown>[] }[] }[] };
  assert.deepEqual(sent.resourceLogs[0]?.resource.attributes, [{ key: "service.name", value: { stringValue: "fff-api" } }, { key: "deployment.environment", value: { stringValue: "test" } }]);
  const [first, second] = sent.resourceLogs[0]?.scopeLogs[0]?.logRecords ?? [];
  assert.match(String(first?.["timeUnixNano"]), /^\d{13}000000$/);
  assert.deepEqual([first?.["severityNumber"], first?.["severityText"], first?.["body"]], [9, "INFO", { stringValue: "payment.recorded" }]);
  assert.deepEqual(first?.["attributes"], [
    { key: "householdId", value: { stringValue: "h1" } },
    { key: "amountKr", value: { intValue: "1200" } },
    { key: "replay", value: { boolValue: false } },
    { key: "ratio", value: { doubleValue: 0.5 } },
  ]);
  assert.deepEqual([second?.["severityNumber"], second?.["attributes"]], [17, [{ key: "detail", value: { stringValue: "refused [personnummer]" } }]]);
  assert.ok(!stdout.join().includes("glc_secret"), "the token is never written");

  for (const failure of [500, 0]) {
    status = failure;
    otlp.log("info", "request", { status: 200 });
    await otlp.flush();
  }
  assert.equal(stdout.filter((l) => l.includes('"event":"log.ship_failed"')).length, 2, "a failure is noted on stdout, and nothing throws");
  assert.match(stdout.join("\n"), /OTLP answered 500/);
  assert.match(stdout.join("\n"), /ECONNREFUSED/);

  for (let i = 0; i < 100; i++) otlp.log("info", "request", { i });
  assert.equal(requests.length, 4, "a full batch is sent without waiting for the timer");
  assert.throws(() => otlpLogger({ ...config, endpoint: "http://otlp.example/otlp" }), /https/);
});

// ---------- Found by review ----------

test("of two deliveries of one payment at the same time, one makes the keys and the other is asked back", async () => {
  const grants: string[] = [];
  // A door as slow as a network call: the second delivery arrives while the first is still granting.
  const door = { grant: async ({ email, personId, season }: { email: string; personId: string; season: number }) => { grants.push(email); await new Promise((resolve) => setTimeout(resolve, 5)); return { ok: true as const, keyId: `key-${season}-${personId}-${grants.length}` }; }, revoke: async () => ({ ok: true as const }) };
  const w = world(undefined, { door });
  await w.call("POST", "/api/signup", family());
  const replies = await Promise.all([w.pay({ amountKr: 1200 }), w.pay({ amountKr: 1200, eventId: "evt_2" })]);
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 503], "the second found the step held, and is asked to come back");
  assert.deepEqual(grants, ["nils@example.se", "maja@example.se", "olle@example.se"], "one key per address");
  const retry = await w.pay({ amountKr: 1200, eventId: "evt_2" });
  assert.equal(retry.status, 200, "the provider's retry, once the step is done, is a replay that finds the keys");
  assert.deepEqual(grants, ["nils@example.se", "maja@example.se", "olle@example.se"], "and makes none");
  await drainMail(w.deps);
  assert.equal(w.mailer.sent.length, 1);
});

test("a personnummer that will not open holds back that member only", async () => {
  const w = world();
  await w.call("POST", "/api/signup", family());
  await w.pay({ amountKr: 1200 });
  const household = await w.registry.household("id-1");
  assert.ok(household);
  // Maja's sealed value is replaced by Nils's: bound to another person, so it cannot be opened.
  const tampered = { ...household, people: household.people.map((p, i) => (i === 1 ? { ...p, personnummerSealed: household.people[0]?.personnummerSealed ?? "" } : p)) };
  const registry = { ...w.registry, household: async () => tampered };
  const federation = memoryFederation((m) => ({ ok: true, ref: `rf-${m.firstName}` }));

  assert.deepEqual(await deliver({ ...w.deps, registry, federation }), { delivered: 2, retried: 1, failed: 0 });
  assert.deepEqual(federation.received.map((m) => m.firstName), ["Nils", "Olle"]);
  assert.match(w.alerts.join(), /A member could not be read for the federation.*person id-3/);
  const [waiting] = await w.registry.outbox(null, 100);
  assert.deepEqual([waiting?.personId, waiting?.attempts], ["id-3", 1], "kept in the queue for when the key is right again");

  await w.call("POST", "/api/signup", { ...family(), people: [person({ email: "karin@example.se" })] });
  // id-5 went to the first household's receipt in the mail outbox.
  await w.pay({ amountKr: 600, checkoutId: "cs_id-6", householdId: "id-6", eventId: "evt_3" });
  const both = { ...w.registry, household: async (id: string) => (id === "id-1" ? tampered : w.registry.household(id)) };
  const exported = await exportPending({ ...w.deps, registry: both });
  assert.deepEqual([exported.count, exported.unreadable, exported.csv.split("\n").length - 2], [1, 1, 1], "the readable member is exported, the other is counted");
  assert.equal((await w.registry.outbox(null, 100)).length, 1, "and still waits");
});

test("what an outside system says is scrubbed before it is stored", async () => {
  const door = memoryDoor({ ok: false, skipped: false, error: "no such user nils@example.se" });
  const federation = memoryFederation((m) => ({ ok: false, retry: m.firstName !== "Olle", error: `rejected ${m.personnummer}` }));
  const w = world(undefined, { door, federation });
  await w.call("POST", "/api/signup", family());
  await w.pay({ amountKr: 1200 });
  await deliver(w.deps);

  assert.equal((await w.registry.household("id-1"))?.people[0]?.doorError, "no such user [email]");
  assert.deepEqual((await w.registry.outbox(null, 100)).map((e) => e.lastError), ["rejected [personnummer]", "rejected [personnummer]"]);
  assert.deepEqual([...w.registry.settled.values()].filter((o) => o.kind === "failed"), [{ kind: "failed", error: "rejected [personnummer]" }]);
  assert.ok(!w.alerts.join().includes("nils@example.se") && !/\d{12}/.test(w.alerts.join()), "and before it is put in an alert");
});

test("a failure is readable by the club's site, and a body is cut off at the limit while it is read", async () => {
  const w = world();
  const broken = { ...w.registry, createHousehold: async () => { throw new Error("disk full"); } };
  const failed = await handle({ ...w.deps, registry: broken }, new Request("https://api.example/api/signup", { method: "POST", headers: { origin: SITE }, body: JSON.stringify(family()) }), "203.0.113.7");
  assert.deepEqual([failed.status, failed.headers.get("access-control-allow-origin")], [500, SITE]);

  // No Content-Length and no end: only reading it can tell that it is too large.
  let pulled = 0;
  const endless = (): ReadableStream<Uint8Array> => new ReadableStream({ pull: (controller) => (pulled++, controller.enqueue(new Uint8Array(16 * 1024).fill(97))) }, { highWaterMark: 0 });
  for (const path of ["/api/signup", "/api/stripe/webhook"]) {
    pulled = 0;
    const response = await handle(w.deps, new Request(`https://api.example${path}`, { method: "POST", body: endless(), duplex: "half" }), "203.0.113.7");
    assert.equal(response.status, 413);
    assert.ok(pulled <= 6, `${path}: reading stopped at the limit, after ${pulled} chunks`);
  }
});

test("an alert that fails does not fail the payment, or block the household's next delivery", async () => {
  const down = { grant: async () => { throw new Error("door unreachable"); }, revoke: async () => ({ ok: true as const }) };
  const w = world(undefined, { door: down, alert: async () => { throw new Error("alert sink down"); } });
  await w.call("POST", "/api/signup", family());
  const first = await w.pay({ amountKr: 1200 });
  assert.deepEqual([first.status, await first.json()], [200, { received: true }]);
  // The key step tells a person and carries on, whether or not the telling works.
  assert.equal(w.logs.filter((line) => line.includes('"event":"door.not_granted"')).length, 3);

  const mended = memoryDoor();
  const again = await handle({ ...w.deps, door: mended }, new Request("https://api.example/api/stripe/webhook", { method: "POST", headers: { "stripe-signature": "signed" }, body: JSON.stringify({ eventId: "evt_2", checkoutId: "cs_id-1", householdId: "id-1", amountKr: 1200, live: false }) }), "");
  assert.deepEqual(await again.json(), { received: true, replay: true });
  assert.equal(mended.grants.length, 3, "the redelivery finished the door step");
});

// ---------- Payment by hand: the signup goes to the board's registry ----------

const byHand = (at?: string, over: Partial<Deps> = {}) => {
  const intake = memoryIntake();
  // The keys and the mail are handed on to outlive the answer: settled() waits for them, as a Worker does.
  const handedOn: Promise<unknown>[] = [];
  const w = world(at, { manual: { intake, swish: "123 001 91 90", bankgiro: "344-4718" }, background: (work) => void handedOn.push(work), ...over });
  return { intake, ...w, settled: () => Promise.all(handedOn) };
};

test("by hand: the offer says how to pay, and until when one may pay later", async () => {
  const w = byHand("2026-12-13T12:00:00Z", { club: { ...CLUB, season: 2027 } });
  const offer = (await (await w.call("GET", `/api/g/${CLUB.slug}/offer`)).json()) as { manual: unknown };
  assert.deepEqual(offer.manual, { swish: "123 001 91 90", bankgiro: "344-4718", payLaterBy: "2027-01-28" });
  const november = (await (await byHand().call("GET", `/api/g/${CLUB.slug}/offer`)).json()) as { manual: unknown };
  assert.deepEqual(november.manual, { swish: "123 001 91 90", bankgiro: "344-4718", payLaterBy: null }, "November sells this season: nothing to pay later");
  assert.equal(((await (await world().call("GET", `/api/g/${CLUB.slug}/offer`)).json()) as { manual: unknown }).manual, null, "card payment: no instructions");

  // By the Swedish calendar: 23:30 UTC on 30 November is already December in Stockholm.
  assert.deepEqual(
    ["2026-11-13T12:00:00Z", "2026-11-30T22:30:00Z", "2026-11-30T23:30:00Z", "2026-12-31T22:59:00Z", "2026-12-31T23:30:00Z", "2027-01-28T12:00:00Z", "2027-01-28T23:30:00Z", "2027-06-01T12:00:00Z"].map((at) => payLaterBy(new Date(at))),
    [null, null, "2027-01-28", "2027-01-28", "2027-01-28", "2027-01-28", null, null],
  );
});

test("by hand: a signup reaches the registry whole, and the member gets a reference to pay with", async () => {
  // December: the next season is on sale, and may be paid for in January.
  const w = byHand("2026-12-13T12:00:00Z", { club: { ...CLUB, season: 2027 } });
  const response = await w.call("POST", "/api/signup", { ...family(), payLater: true });
  assert.deepEqual(await response.json(), { reference: "FFF-EB66C623", totalKr: 1200, swish: "123 001 91 90", bankgiro: "344-4718", payLaterBy: "2027-01-28" });
  await w.settled();

  const [signup] = w.intake.signups;
  assert.deepEqual({ ...signup, people: signup?.people.length }, { reference: "FFF-EB66C623", season: 2027, planName: "Familj", receivedAt: new Date("2026-12-13T12:00:00Z"), totalKr: 1200, payLaterBy: "2027-01-28", people: 3 });
  assert.deepEqual(signup?.people[0], { primary: true, firstName: "Nils", lastName: "Svensson", personnummer: NILS.replace("-", ""), email: "nils@example.se", phone: "46701740605", guardianName: null, guardianContact: null, paddlingGroups: [], tavlingslicens: false, gymKr: 400, keyEmail: "nils@example.se" });
  assert.deepEqual([signup?.people[1]?.gymKr, signup?.people[1]?.guardianName, signup?.people[1]?.paddlingGroups, signup?.people[2]?.gymKr], [200, "Nils Svensson", ["Strömmare"], 0], "the board's spreadsheet gets the group's name");

  assert.equal(w.payments.checkouts.length, 0, "no checkout");
  assert.equal(await w.registry.household("id-1"), null, "nothing is stored here");
  assert.deepEqual([w.outbox.rows.size, w.mailer.sent.length], [1, 0], "queued after the keys, sent by the drain");
  await drainMail(w.deps);
  assert.equal(w.mailer.sent.length, 1);
  const mail = w.mailer.sent[0];
  assert.equal(mail?.to, "nils@example.se");
  assert.equal(mail?.subject, "Din anmälan till Floda Forsfarare 2027");
  for (const part of ["Summa: 1200 kr", "Swish: 123 001 91 90", "Bankgiro: 344-4718", "Ange referens: FFF-EB66C623", "Betala senast 28 januari.", "Så kommer du in i klubbhuset", "Nyckeln gäller till och med 31 december 2027.", "gymmets Messenger-grupp"]) assert.ok(mail?.text.includes(part), part);
  const secrets = [NILS, MAJA, OLLE].flatMap((p) => [p, p.replace("-", ""), p.slice(2)]);
  for (const secret of secrets) assert.ok(!JSON.stringify([w.mailer.sent, [...w.outbox.rows.values()]]).includes(secret), "no personnummer in the mail or the outbox");
  for (const secret of [...secrets, "nils@example.se", "Svensson", "070-174 06 05", "46701740605"]) assert.ok(!w.logs.join("\n").includes(secret), `${secret} is not in a log line`);
  assert.match(w.logs.join("\n"), /"event":"signup.received","reference":"FFF-EB66C623","people":3,"totalKr":1200,"payLater":true/);
});

test("by hand: paying later exists only when it is offered and asked for", async () => {
  const asked = byHand("2027-06-01T12:00:00Z", { club: { ...CLUB, season: 2027 } });
  await asked.call("POST", "/api/signup", { ...family(), payLater: true });
  await asked.settled();
  assert.equal(asked.intake.signups[0]?.payLaterBy, null, "June: not offered, whatever the request says");
  await drainMail(asked.deps);
  assert.ok(asked.mailer.sent[0]?.text.includes("Betala så snart du kan"));

  const quiet = byHand("2026-12-13T12:00:00Z", { club: { ...CLUB, season: 2027 } });
  await quiet.call("POST", "/api/signup", family());
  assert.equal(quiet.intake.signups[0]?.payLaterBy, null, "December, but not asked for");
});

test("by hand: a registry that cannot take the signup tells the member, and sends no mail", async () => {
  const intake = memoryIntake({ fail: true });
  const w = world(undefined, { manual: { intake, swish: "1", bankgiro: "2" } });
  const response = await w.call("POST", "/api/signup", family());
  assert.equal(response.status, 502);
  assert.deepEqual(await errorsOf(response), ["Anmälan kunde inte tas emot just nu. Försök igen om en stund."]);
  assert.deepEqual([w.outbox.rows.size, w.mailer.sent.length], [0, 0], "nothing queued, nothing sent");
  assert.match(w.logs.join("\n"), /"level":"error","event":"intake.failed"/);
});

test("by hand: an outbox that cannot take the mail does not undo the signup", async () => {
  const outbox = { ...memoryOutbox(), enqueue: async () => { throw new Error("insert for nils@example.se timed out"); } };
  const w = byHand(undefined, { outbox });
  const response = await w.call("POST", "/api/signup", family());
  assert.deepEqual([response.status, w.intake.signups.length], [200, 1]);
  await w.settled();
  assert.equal(((await response.json()) as { payLaterBy: unknown }).payLaterBy, null, "not asked for: the answer says so");
  assert.deepEqual(w.alerts, ["A signup confirmation may not have been queued: Signup FFF-EB66C623 is in the registry, but queueing its mail failed: insert for [email] timed out. Look for the reference in email_outbox before sending a confirmation by hand."]);
});

test("by hand: the answer waits for neither the keys nor the mail, which are handed on to outlive it", async () => {
  let finish: () => void = () => undefined;
  let called: () => void = () => undefined;
  const queueing = new Promise<void>((resolve) => (called = resolve));
  const outbox = { ...memoryOutbox(), enqueue: () => new Promise<void>((resolve) => ((finish = resolve), called())) };
  const background: Promise<unknown>[] = [];
  const w = byHand(undefined, { outbox, background: (work) => void background.push(work) });
  const started = performance.now();
  const response = await w.call("POST", "/api/signup", family());
  assert.equal(response.status, 200);
  assert.ok(performance.now() - started < 500, "answered before the queue did");
  assert.equal(background.length, 1, "the keys, then the mail, as one piece of work");
  await queueing;
  finish();
  await Promise.all(background);
  assert.deepEqual(w.alerts, [], "it got there in the end: nothing to report");
});

/** A door that remembers what it was asked for, answering as told. */
const askedDoor = (result?: GrantResult) => {
  const asked: { email: string; personId: string; season: number }[] = [];
  const door: DoorAccess = { grant: async (key) => (asked.push({ ...key }), result ?? { ok: true, keyId: `key-${key.personId}` }), revoke: async () => ({ ok: true }) };
  return { asked, door };
};

test("by hand: the gym key is granted at signup, one per address, before anyone has paid", async () => {
  const { asked, door } = askedDoor();
  const background: Promise<unknown>[] = [];
  const w = byHand(undefined, { door, background: (work) => void background.push(work) });
  // Olle has no address of his own: his key goes to the one who signed up, and is the same key.
  const signup = family();
  (signup["people"] as Record<string, unknown>[])[2] = { ...(signup["people"] as Record<string, unknown>[])[2], email: "" };
  const response = await w.call("POST", "/api/signup", signup);
  assert.equal(response.status, 200);
  await Promise.all(background);

  assert.deepEqual(asked.map((k) => [k.email, k.season]), [["nils@example.se", 2026], ["maja@example.se", 2026]]);
  assert.equal(w.payments.checkouts.length, 0, "no payment is involved");
  assert.deepEqual(w.alerts, []);
  assert.equal(w.logs.filter((line) => line.includes('"event":"door.granted","reference":"FFF-EB66C623"')).length, 2);
  assert.ok(!w.logs.join("\n").includes("@example.se"), "no address in a log line");

  // The key is named after the address, whatever its case, not after the signup: a signup sent
  // again asks Parakey for the key it already made.
  const again = byHand(undefined, { door, background: (work) => void background.push(work) });
  await again.call("POST", "/api/signup", { ...family(), people: [person({ email: "Nils@Example.se", gym: true })] });
  await Promise.all(background);
  assert.equal(asked[2]?.personId, asked[0]?.personId, "the same name for the same address");
  assert.equal(asked[2]?.email, "nils@example.se", "and Parakey is asked about it in one form");
  assert.notEqual(asked[1]?.personId, asked[0]?.personId);
  assert.doesNotMatch(asked[0]?.personId ?? "", /nils|example/, "the name says nothing about the address");
});

test("by hand: a Parakey that hangs is told to a person within the budget, and an address off the allowlist stays quiet", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const asked: string[] = [];
    // As the adapter does: an address off the allowlist is answered at once, before any call.
    const door: DoorAccess = {
      allows: (email) => email !== "olle@example.se",
      grant: async (key) => (asked.push(key.email), key.email === "olle@example.se" ? { ok: false, skipped: true, error: "skipped: not on the test-phase allowlist" } : new Promise<never>(() => undefined)),
      revoke: async () => ({ ok: true }),
    };
    const background: Promise<unknown>[] = [];
    const w = byHand(undefined, { door, background: (work) => void background.push(work) });
    await w.call("POST", "/api/signup", family());
    const settled = Promise.all(background);
    // The first hang spends the time. Maja's address is then not asked; Olle's, which the door skips
    // without calling Parakey, races a timer of zero that fires only when the mocked clock moves.
    for (let i = 0; i < 4; i++) {
      mock.timers.tick(GRANT_BUDGET_MS);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await settled;
    assert.deepEqual(asked, ["nils@example.se", "olle@example.se"], "once the time is spent, Maja's address is not put to Parakey; Olle's is skipped without it");
    assert.equal(w.alerts.length, 2, "Nils's hang and Maja's unasked address are told to a person; Olle's, off the allowlist, is not");
    assert.equal(
      w.alerts[0],
      'A clubhouse key may not have been created: For signup FFF-EB66C623, for one of its addresses (the spreadsheet\'s "Nyckel till" column) Parakey did not answer in time, or was not asked once the time was spent. Look in Parakey for a key on that address, and make one by hand only if there is none.',
      "the call given up on may still make the key, so the alert does not say it was not made",
    );
    assert.match(w.logs.join("\n"), /"event":"door.not_granted".*no answer from Parakey in time/);
  } finally {
    mock.timers.reset();
  }
});

test("by hand: the key is granted even where nothing keeps background work alive (the local server)", async () => {
  const { asked, door } = askedDoor();
  const w = byHand(undefined, { door });
  await w.call("POST", "/api/signup", { ...family(), people: [person({ gym: true })] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(asked.map((k) => k.email), ["nils@example.se"]);
});

test("the Worker wires the door with payment by hand, and only the door of the card flow's parts", async () => {
  const parts = payment({ PAYMENT: "manual" }, { query: async () => { throw new Error("no database here"); } } as never, memoryIntake() as never, CLUB.slug);
  // No Parakey token: a key is skipped, quietly, rather than refused by a part that is not wired.
  assert.deepEqual(await parts.door.grant({ email: "nils@example.se", personId: "m1", season: 2026 }), { ok: false, skipped: true, error: "skipped: Parakey is not configured" });
  assert.throws(() => void parts.registry.household("h1"), /not wired/, "the registry stays off");

  // With a token, the door is Parakey's: its allowlist answers, without a call.
  const parakeyParts = payment(
    { PAYMENT: "manual", PARAKEY_TOKEN: "token", PARAKEY_DOMAIN_ID: "d1", PARAKEY_ACCESS_ID: "a1", PARAKEY_ALLOWED_EMAILS: "maja@example.se" },
    { query: async () => { throw new Error("no database here"); } } as never,
    memoryIntake() as never,
    CLUB.slug,
  );
  assert.deepEqual(await parakeyParts.door.grant({ email: "nils@example.se", personId: "m1", season: 2026 }), { ok: false, skipped: true, error: "skipped: not on the test-phase allowlist" });
});

test("by hand: a key Parakey refuses is told to a person, one it skips is not", async () => {
  const refused = askedDoor({ ok: false, skipped: false, error: "Parakey refused nils@example.se" });
  const background: Promise<unknown>[] = [];
  const w = byHand(undefined, { door: refused.door, background: (work) => void background.push(work) });
  const response = await w.call("POST", "/api/signup", { ...family(), people: [person({ gym: true })] });
  assert.equal(response.status, 200, "the signup stands");
  await Promise.all(background);
  assert.deepEqual(w.alerts, [
    'A clubhouse key could not be created: For signup FFF-EB66C623, the key for one of its addresses (the spreadsheet\'s "Nyckel till" column) could not be made: Parakey refused [email]. Make it by hand in Parakey.',
  ]);
  assert.match(w.logs.join("\n"), /"level":"error","event":"door.not_granted","reference":"FFF-EB66C623","skipped":false/);

  const skipped = askedDoor({ ok: false, skipped: true, error: "skipped: not on the test-phase allowlist" });
  const quiet = byHand(undefined, { door: skipped.door, background: (work) => void background.push(work) });
  await quiet.call("POST", "/api/signup", { ...family(), people: [person({ gym: true })] });
  await Promise.all(background);
  assert.deepEqual(quiet.alerts, [], "not on the allowlist is not a fault");
  assert.match(quiet.logs.join("\n"), /"level":"info","event":"door.not_granted","reference":"FFF-EB66C623","skipped":true/);
});

test("by hand: the clubhouse key comes without gym too; no rows in the spreadsheet, no key", async () => {
  const { asked, door } = askedDoor();
  const background: Promise<unknown>[] = [];
  const w = byHand(undefined, { door, background: (work) => void background.push(work) });
  await w.call("POST", "/api/signup", { ...family(), people: [person({})] });
  await Promise.all(background);
  assert.deepEqual([asked.map((k) => k.email), background.length], [["nils@example.se"], 1], "the key, then the confirmation, handed on as one");
  asked.length = 0;

  const intake = memoryIntake({ fail: true });
  const refused = world(undefined, { manual: { intake, swish: "1", bankgiro: "2" }, door, background: (work) => void background.push(work) });
  assert.equal((await refused.call("POST", "/api/signup", family())).status, 502);
  await Promise.all(background);
  assert.equal(asked.length, 0, "a key with no signup behind it would be nobody's to follow up");
});

test("a mobile number is needed from the one who signs up, and has to look like one", () => {
  const errors = (people: Record<string, unknown>[]): string[] => {
    const result = validateSignup(CLUB, { ...family(), people });
    return result.ok ? [] : result.errors;
  };
  assert.deepEqual(errors([person({ phone: "" })]), ["Nils Svensson: huvudkontakten behöver mobilnummer."]);
  assert.deepEqual(errors([person({ phone: "ring mig" })]), ["Nils Svensson: mobilnumret ser inte giltigt ut."]);
  assert.deepEqual(errors([person({ phone: "+46 70-174 06 05" }), person({ firstName: "Maja", personnummer: MAJA, phone: "", guardianName: "Nils Svensson", guardianContact: "070" })]), [], "the others may leave it out");
});

// ---------- Google Sheets ----------

test("a signup becomes one row per person, in the order of the header", () => {
  const rows = rowsOf({
    reference: "FFF-1A2B3C", season: 2027, planName: "Familj", receivedAt: new Date("2026-11-16T20:04:00Z"), totalKr: 1200, payLaterBy: "2027-01-28",
    people: [
      { primary: true, firstName: "Nils", lastName: "=HYPERLINK(1)", personnummer: "198503142393", email: "nils@example.se", phone: "070-174 06 05", guardianName: null, guardianContact: null, paddlingGroups: ["Långfärd", "Fors"], tavlingslicens: true, gymKr: 400, keyEmail: "nils@example.se" },
      { primary: false, firstName: "Maja", lastName: "Svensson", personnummer: "201206072397", email: null, phone: null, guardianName: "Nils Svensson", guardianContact: "070-174 06 05", paddlingGroups: [], tavlingslicens: false, gymKr: null, keyEmail: null },
    ],
  });
  assert.deepEqual(rows, [
    ["2026-11-16 21:04", "FFF-1A2B3C", 2027, "Familj", "Ja", "Nils", "=HYPERLINK(1)", "19850314-2393", "nils@example.se", "070-174 06 05", "", "", "Långfärd, Fors", "Ja", "Ja", 400, "nils@example.se", 1200, "2027-01-28"],
    ["2026-11-16 21:04", "FFF-1A2B3C", 2027, "Familj", "Nej", "Maja", "Svensson", "20120607-2397", "", "", "Nils Svensson", "070-174 06 05", "", "Nej", "Nej", "", "", "", "2027-01-28"],
  ]);
  assert.equal(SHEET_COLUMNS.length, (rows[0]?.length ?? 0) + 1, "every written column has a header, plus the board's own");
  assert.equal(SHEET_COLUMNS.at(-1), "Betald");
});

test("a signup already paid fills in the board's Betald column, on every row", () => {
  const person = { primary: true, firstName: "Nils", lastName: "Svensson", personnummer: "198503142393", email: "nils@example.se", phone: null, guardianName: null, guardianContact: null, paddlingGroups: [], tavlingslicens: false, gymKr: null, keyEmail: null };
  const rows = rowsOf({ reference: "FFF-1A2B3C", season: 2027, planName: "Familj", receivedAt: new Date("2026-11-16T20:04:00Z"), totalKr: 600, payLaterBy: null, paid: "Stripe 2026-11-16", people: [person, { ...person, primary: false }] });
  assert.deepEqual(rows.map((row) => [row.length, row.at(-1)]), [[SHEET_COLUMNS.length, "Stripe 2026-11-16"], [SHEET_COLUMNS.length, "Stripe 2026-11-16"]]);
});

test("a card payment writes the household to the board's spreadsheet once, with Betald filled in", async () => {
  const board = memoryIntake();
  const w = world(undefined, { board });
  await w.call("POST", "/api/signup", family());
  await w.pay({ amountKr: 1200 });
  await w.pay({ amountKr: 1200, eventId: "evt_2" });
  assert.equal(board.signups.length, 1, "a replay writes nothing more");
  const written = board.signups[0];
  assert.equal(written?.paid, "Stripe 2026-11-13");
  assert.deepEqual(written?.people.map((p) => [p.firstName, p.personnummer.length, p.keyEmail]), [["Nils", 12, "nils@example.se"], ["Maja", 12, "maja@example.se"], ["Olle", 12, "olle@example.se"]]);
  assert.equal(written?.planName, "Familj");
});

test("a failed door step still sends the receipt and writes the board's rows", async () => {
  const board = memoryIntake();
  const registry = { ...memoryRegistry(), recordDoor: async () => { throw new Error("connection lost"); } };
  const w = world(undefined, { board, registry });
  await w.call("POST", "/api/signup", family());
  assert.equal((await w.pay({ amountKr: 1200 })).status, 200);
  assert.ok(w.alerts.some((a) => a.includes("the door step failed")));
  assert.equal(board.signups.length, 1);
  await drainMail(w.deps);
  assert.equal(w.mailer.sent.length, 1);
});

test("a spreadsheet that refuses a paid household is told to a human, and the payment stands", async () => {
  const w = world(undefined, { board: memoryIntake({ fail: true }) });
  await w.call("POST", "/api/signup", family());
  const reply = await w.pay({ amountKr: 1200 });
  assert.equal(reply.status, 200);
  assert.equal((await w.registry.household("id-1"))?.paid, true);
  assert.ok(w.alerts.some((a) => a.startsWith("A paid signup is missing from the spreadsheet")));
  await drainMail(w.deps);
  assert.equal(w.mailer.sent.length, 1, "the receipt still goes out");
});

test("a receipt that cannot be queued still writes the household to the spreadsheet, and is told to a human", async () => {
  const board = memoryIntake();
  const outbox = { ...memoryOutbox(), enqueue: async () => { throw new Error("insert timed out"); } };
  const w = world(undefined, { board, outbox });
  await w.call("POST", "/api/signup", family());
  const reply = await w.pay({ amountKr: 1200 });
  assert.equal(reply.status, 200);
  assert.equal(board.signups.length, 1);
  assert.ok(w.alerts.some((a) => a.startsWith("A paid signup needs attention")));
});

test("Sheets: rows are appended as plain values with a token signed by the service account", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  let appendStatus = 200;
  let seconds = 1_800_000_000;
  const intake = sheetsIntake({
    spreadsheetId: "sheet-1", tab: "Anmälningar 2027", clientEmail: "fff-api@club.iam.gserviceaccount.com",
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), now: () => new Date(seconds * 1000),
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, body: String(init?.body) });
      if (String(url).includes("oauth2")) return Response.json({ access_token: `token-${calls.length}`, expires_in: 3600 });
      return new Response("the sheet says no, and quotes 198503142393", { status: appendStatus });
    }) as typeof fetch,
  });
  const signup = { reference: "FFF-1A2B3C", season: 2027, planName: "Vuxen", receivedAt: new Date("2026-11-16T20:04:00Z"), totalKr: 450, payLaterBy: null, people: [{ primary: true, firstName: "Nils", lastName: "Svensson", personnummer: "198503142393", email: "nils@example.se", phone: "070", guardianName: null, guardianContact: null, paddlingGroups: [], tavlingslicens: false, gymKr: null, keyEmail: null }] };

  await intake.accept(signup);
  await intake.accept(signup);
  assert.deepEqual(calls.map((c) => new URL(c.url).hostname), ["oauth2.googleapis.com", "sheets.googleapis.com", "sheets.googleapis.com"], "the token is asked for once and reused");

  const [jwtHeader, claims, signature] = new URLSearchParams(calls[0]?.body).get("assertion")?.split(".") ?? [];
  assert.deepEqual(JSON.parse(Buffer.from(claims ?? "", "base64url").toString()), { iss: "fff-api@club.iam.gserviceaccount.com", scope: "https://www.googleapis.com/auth/spreadsheets", aud: "https://oauth2.googleapis.com/token", iat: seconds, exp: seconds + 3600 });
  assert.ok(createVerify("RSA-SHA256").update(`${jwtHeader}.${claims}`).verify(publicKey, Buffer.from(signature ?? "", "base64url")), "signed with the account's key");

  const append = new URL(calls[1]?.url ?? "");
  assert.equal(decodeURIComponent(append.pathname), "/v4/spreadsheets/sheet-1/values/'Anmälningar 2027'!A1:append");
  assert.deepEqual([append.searchParams.get("valueInputOption"), append.searchParams.get("insertDataOption")], ["RAW", "INSERT_ROWS"], "RAW: a cell is never read as a formula");
  assert.equal(calls[1]?.headers["Authorization"], "Bearer token-1");
  assert.deepEqual(JSON.parse(calls[1]?.body ?? ""), { values: rowsOf(signup) });

  seconds += 3600;
  await intake.accept(signup);
  assert.equal(calls.filter((c) => c.url.includes("oauth2")).length, 2, "a new token when the old one has run out");

  appendStatus = 403;
  await assert.rejects(intake.accept(signup), (error: Error) => error.message === "Google Sheets append 403", "the status only: the answer's text is not repeated");
});

test("Sheets: the token and the append share one deadline, shorter than the form's patience", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const signals: AbortSignal[] = [];
  const intake = sheetsIntake({
    spreadsheetId: "sheet-1", tab: "T", clientEmail: "a@b.iam.gserviceaccount.com", privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), deadlineMs: 40,
    fetch: ((url: string | URL | Request, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      // The token comes at once; the append never answers.
      if (String(url).includes("oauth2")) return Promise.resolve(Response.json({ access_token: "t", expires_in: 3600 }));
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error)));
    }) as typeof fetch,
  });
  const started = Date.now();
  await assert.rejects(intake.accept({ reference: "FFF-1", season: 2027, planName: "Vuxen", receivedAt: new Date(), totalKr: 1, payLaterBy: null, people: [] }), /timeout|aborted/i);
  assert.ok(Date.now() - started < 1000, "given up at the deadline");
  assert.equal(signals[0], signals[1], "one signal for both calls");
});

// ---------- Gym keys: one per address ----------

test("a child without an address shares the key of the one who signed up, and someone with one gets their own", async () => {
  const { call, pay, registry, door } = world();
  const shared = { ...family(), people: (family()["people"] as Record<string, unknown>[]).map((p, i) => (i === 2 ? { ...p, email: "" } : p)) };
  await call("POST", "/api/signup", shared);
  await pay({ amountKr: 1200 });
  assert.deepEqual(door.grants, ["nils@example.se", "maja@example.se"], "one key per address");
  assert.deepEqual((await registry.household("id-1"))?.people.map((p) => p.doorKeyId), [keyFor("nils@example.se"), keyFor("maja@example.se"), keyFor("nils@example.se")]);
});

test("the same address written differently is still one key, and a replay grants nothing more", async () => {
  const { call, pay, registry, door } = world();
  const people = family()["people"] as Record<string, unknown>[];
  await call("POST", "/api/signup", { ...family(), people: [people[0], { ...people[1], email: " NILS@example.se" }, { ...people[2], email: "" }] });
  await pay({ amountKr: 1200 });
  await pay({ amountKr: 1200, eventId: "evt_2" });
  assert.deepEqual(door.grants, ["nils@example.se"]);
  assert.deepEqual(new Set((await registry.household("id-1"))?.people.map((p) => p.doorKeyId)), new Set([keyFor("nils@example.se")]));
});

test("a shared key that could not be made is reported once, and is made for all by a replay", async () => {
  const broken = memoryDoor({ ok: false, skipped: false, error: "Parakey create 500" });
  const w = world(undefined, { door: broken });
  const people = family()["people"] as Record<string, unknown>[];
  await w.call("POST", "/api/signup", { ...family(), people: [people[0], { ...people[1], email: "" }, { ...people[2], email: "" }] });
  await w.pay({ amountKr: 1200 });
  assert.equal(w.alerts.filter((a) => a.startsWith("A clubhouse key could not be created")).length, 1);
  assert.deepEqual((await w.registry.household("id-1"))?.people.map((p) => p.doorError), ["Parakey create 500", "Parakey create 500", "Parakey create 500"]);

  const mended = memoryDoor();
  await handle({ ...w.deps, door: mended }, new Request("https://api.example/api/stripe/webhook", { method: "POST", headers: { "stripe-signature": "signed" }, body: JSON.stringify({ eventId: "evt_1", checkoutId: "cs_id-1", householdId: "id-1", amountKr: 1200, live: false }) }), "");
  assert.deepEqual(mended.grants, ["nils@example.se"]);
  assert.deepEqual((await w.registry.household("id-1"))?.people.map((p) => [p.doorKeyId, p.doorError]), [[keyFor("nils@example.se"), null], [keyFor("nils@example.se"), null], [keyFor("nils@example.se"), null]]);
});

test("by hand: the board sees where each clubhouse key goes, gym or not", async () => {
  const w = byHand();
  const people = family()["people"] as Record<string, unknown>[];
  await w.call("POST", "/api/signup", { ...family(), people: [people[0], people[1], { ...people[2], email: "", gym: false }, person({ firstName: "Karin", personnummer: pnr("19860101", "238"), email: "karin@example.se", phone: "" })] });
  assert.deepEqual(w.intake.signups[0]?.people.map((p) => [p.keyEmail, p.gymKr !== null]), [["nils@example.se", true], ["maja@example.se", true], ["nils@example.se", false], ["karin@example.se", false]]);
});

// ---------- Phone numbers in one form ----------

test("a phone number is kept in one form however it was written", () => {
  for (const written of ["0701740605", "070-174 06 05", "070 174 06 05", "+46701740605", "+46 70 174 06 05", "46701740605", "0046 70 174 06 05", "+46 (0)70-174 06 05", "+46070 174 06 05"]) {
    assert.equal(formatPhone(written), "46701740605", written);
  }
  for (const written of ["46 070 174 06 05", "460701740605"]) assert.equal(formatPhone(written), "46701740605", written);
  // Without a plus, 46 is read as Sweden only before a mobile number: nothing else loses its digits.
  for (const written of ["463 555 1234", "46 174 06 05", "46-1234567"]) assert.equal(formatPhone(written), written, written);
  assert.equal(formatPhone("+47 912 34 567"), "4791234567", "abroad: the country code and the digits, no plus");
  // Running it again changes nothing: the form formats on leaving the field and the API once more.
  for (const written of ["+46 0070 174 06 05", "+46 00 1234567", "0046 0070 174 06 05", "+46701740605", "0241-123 45", "+47 912 34 567", "46 070 174 06 05"]) {
    assert.equal(formatPhone(formatPhone(written)), formatPhone(written), written);
  }
  assert.equal(formatPhone("+46 0070 174 06 05"), "4600701740605", "a zero too many after +46: every digit kept, not read as a Swedish number");
  // "(0)" is the trunk zero only right after the country code; anywhere else it is a digit.
  assert.equal(formatPhone("070 (0)12 34 56"), "46700123456");
  for (const written of ["+44 (0)20 7946 0958", "+44-(0)20 7946 0958", "+44.(0)20 7946 0958"]) assert.equal(formatPhone(written), "442079460958", written);
  assert.equal(formatPhone("0047 912 34 567"), "4791234567");
  assert.equal(formatPhone("0241-123 45"), "4624112345", "a Swedish number that is not a mobile: 46 and its digits");
  assert.equal(formatPhone(" ring mig "), "ring mig", "not a number: left as typed, for the check to refuse");
  assert.equal(formatPhone(""), "");
});

test("the signup stores the phone number in that form, and still refuses what is not one", async () => {
  const w = byHand();
  await w.call("POST", "/api/signup", { ...family(), people: [person({ phone: "+46 70 174 06 05" })], planCode: "senior" });
  assert.equal(w.intake.signups[0]?.people[0]?.phone, "46701740605");
  const guardians = validateSignup(CLUB, { ...family(), people: [person({}), person({ firstName: "Maja", personnummer: MAJA, guardianName: "Nils Svensson", guardianContact: "070-174 06 05" }), person({ firstName: "Olle", personnummer: OLLE, guardianName: "Nils Svensson", guardianContact: " nils@example.se " })] });
  assert.deepEqual(guardians.ok ? guardians.signup.people.map((p) => p.guardianContact) : guardians.errors, [null, "46701740605", "nils@example.se"], "a guardian's phone number in the same form; an address as typed");
  const refused = validateSignup(CLUB, { ...family(), people: [person({ phone: "+46 (0)7O-123" })] });
  assert.deepEqual(refused.ok ? [] : refused.errors, ["Nils Svensson: mobilnumret ser inte giltigt ut."]);
});

test("the board reads the paddling groups by name; a code no longer offered stays as it is", () => {
  assert.deepEqual(PADDLING_GROUPS.map((g) => g.name), ["Fors", "Strömmare", "Vågare", "Forsare", "Kanotslalom", "Långfärd", "Freestyle", "Multisport"]);
  assert.deepEqual(paddlingGroupNames(["vagare", "multisport"]), ["Vågare", "Multisport"]);
  assert.deepEqual(paddlingGroupNames(["nyborjargrupp"]), ["nyborjargrupp"], "a card-trial household stored before the change");
});

// ---------- One step after confirmation, whichever checkout ----------

test("the club's flag picks the checkout: Swish and bankgiro pay afterwards, Stripe through the provider", () => {
  assert.equal(checkoutOf(byHand().deps), bankSwish);
  assert.equal(checkoutOf(world().deps), stripe);
  assert.deepEqual([bankSwish.flow, stripe.flow], ["pay-after", "provider"]);
});

test("by card too, every member gets the clubhouse key once paid, gym or not, and the receipt says how to get in", async () => {
  const w = world();
  const people = family()["people"] as Record<string, unknown>[];
  await w.call("POST", "/api/signup", { ...family(), people: people.map((p) => ({ ...p, gym: false })) });
  assert.deepEqual(w.door.grants, [], "nothing before the payment");
  await w.pay({ amountKr: 600 });
  assert.deepEqual(w.door.grants, ["nils@example.se", "maja@example.se", "olle@example.se"]);
  assert.deepEqual((await w.registry.household("id-1"))?.people.map((p) => p.doorKeyId), [keyFor("nils@example.se"), keyFor("maja@example.se"), keyFor("olle@example.se")]);
  await drainMail(w.deps);
  const receipt = w.mailer.sent[0]?.text ?? "";
  assert.ok(receipt.includes("Så kommer du in i klubbhuset"), "the key guide");
  assert.ok(!receipt.includes("Messenger"), "no gym, no word of its code lock");
});

test("an address has one key name in both flows and every household, so a second signup finds the key Parakey already made", async () => {
  const { asked, door } = askedDoor();
  const hand = byHand(undefined, { door });
  await hand.call("POST", "/api/signup", { ...family(), people: [person({})] });
  await hand.settled();
  const card = world(undefined, { door });
  await card.call("POST", "/api/signup", { ...family(), people: [person({ email: "NILS@example.se" })] });
  await card.pay({ amountKr: 600 });
  await card.call("POST", "/api/signup", { ...family(), people: [person({})] });
  await card.pay({ amountKr: 600, eventId: "evt_2", checkoutId: "cs_id-4", householdId: "id-4" });
  assert.deepEqual(asked.map((k) => k.email), ["nils@example.se", "nils@example.se", "nils@example.se"]);
  assert.equal(new Set(asked.map((k) => k.personId)).size, 1, "by hand, by card, and by card again: one name");
});



test("a connection lost mid-run is logged, and the socket closing at the end is not", async () => {
  const lines: { level: string; event: string }[] = [];
  const log = (level: string, event: string) => void lines.push({ level, event });
  // A stand-in for pg's client: its socket reports an error when it is closed, as Cloudflare's does.
  const fakeClient = () => {
    const handlers: ((error: Error) => void)[] = [];
    const fail = (text: string) => handlers.forEach((h) => h(new Error(text)));
    const client = {
      on: (_event: "error", handler: (error: Error) => void) => void handlers.push(handler),
      connect: async () => undefined,
      query: async () => ({ rows: [] }),
      end: async () => fail("This socket has been closed."),
      fail,
    };
    return client;
  };
  const made: ReturnType<typeof fakeClient>[] = [];
  const db = connection("postgres://u:p@db.example/fff", log, () => {
    const c = fakeClient();
    made.push(c);
    return c as unknown as pg.Client;
  });
  await db.query("select 1");
  made[0]?.fail("Connection terminated unexpectedly");
  assert.deepEqual(lines, [{ level: "error", event: "db.connection_lost" }], "a loss mid-run alerts");
  await db.end();
  assert.equal(lines.length, 1, "closing on purpose is not a lost connection");
});
