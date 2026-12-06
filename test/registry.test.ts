/**
 * The MemberRegistry contract, run against every implementation. The core's tests use the
 * in-memory one; this file is what makes it a fair stand-in for the database.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import pg from "pg";

import { idrottsarenanPending } from "../src/adapters/idrottsarenan.ts";
import { memoryDoor, memoryLimiter, memoryMailer, memoryOutbox, memoryPayments, memoryRegistry } from "../src/adapters/memory.ts";
import { pooled, postgresRegistry } from "../src/adapters/postgres.ts";
import { sqliteRegistry } from "../src/adapters/sqlite.ts";
import type { Deps } from "../src/deps.ts";
import { handle } from "../src/http.ts";
import { drainMail } from "../src/mail.ts";
import { migrate } from "../src/migrate.ts";
import { deliver, exportPending } from "../src/outbox.ts";
import { aesGcmSealer } from "../src/pnr.ts";
import type { Household, MemberRegistry } from "../src/ports.ts";
import { assertClub } from "../src/pricing.ts";
import { keyNameForAddress } from "../src/locks.ts";

const keyFor = (address: string): string => `key-2026-${keyNameForAddress(address)}`;

const T0 = new Date("2026-11-13T12:00:00.000Z");
const later = (minutes: number): Date => new Date(T0.getTime() + minutes * 60_000);

const household = (id: string, createdAt = T0): Household => ({
  id,
  season: 2026,
  planCode: "familj",
  signupMonth: 11,
  lines: [{ label: "Medlemskap Familj (säsong 2026)", amountKr: 600 }, { label: "Gymaccess Nils Svensson (vuxen)", amountKr: 400 }],
  totalKr: 1000,
  paid: false,
  createdAt,
  people: [
    { id: `${id}-a`, primary: true, firstName: "Nils", lastName: "Svensson", birthYear: 1985, email: "nils@example.se", phone: "070-174 06 05", personnummerSealed: "v1.sealed-a", guardianName: null, guardianContact: null, tavlingslicens: true, paddlingGroups: ["langfard", "fors"], gym: { priceKr: 400, status: "pending", expiresOn: "2026-12-31" }, doorKeyId: null, doorError: null },
    { id: `${id}-b`, primary: false, firstName: "Maja", lastName: "Svensson", birthYear: 2012, email: null, phone: null, personnummerSealed: "v1.sealed-b", guardianName: "Nils Svensson", guardianContact: "070-174 06 06", tavlingslicens: false, paddlingGroups: [], gym: null, doorKeyId: null, doorError: null },
  ],
});

// Postgres when TEST_DATABASE_URL names a database the tests may empty (CI's service container,
// never Neon's production branch): the migrations are applied, and every test starts from empty.
const url = process.env["TEST_DATABASE_URL"];
const pool = url ? new pg.Pool({ connectionString: url, max: 4 }) : null;
after(() => pool?.end());

async function freshPostgres(): Promise<MemberRegistry> {
  if (!pool) throw new Error("no TEST_DATABASE_URL");
  const client = await pool.connect();
  try {
    await migrate(client);
  } finally {
    client.release();
  }
  await pool.query("truncate household, person, payment, federation_outbox");
  return postgresRegistry(pooled(pool));
}

const implementations: [string, () => MemberRegistry | Promise<MemberRegistry>][] = [
  ["memory", memoryRegistry],
  ["sqlite", () => sqliteRegistry(":memory:")],
];
if (pool) implementations.push(["postgres", freshPostgres]);

for (const [name, make] of implementations) {
  test(`${name}: a household comes back exactly as it was stored`, async () => {
    const registry = await make();
    await registry.createHousehold(household("h1"));
    assert.deepEqual(await registry.household("h1"), household("h1"));
    assert.equal(await registry.household("nobody"), null);
  });

  test(`${name}: a payment is recorded once, and queues everyone for the federation`, async () => {
    const registry = await make();
    await registry.createHousehold(household("h1"));
    assert.equal(await registry.recordPayment({ householdId: "nobody", checkoutId: "cs_0", amountKr: 1000, at: T0 }), "unknown-household");
    assert.equal(await registry.recordPayment({ householdId: "h1", checkoutId: "cs_1", amountKr: 1000, at: T0 }), "recorded");
    assert.equal(await registry.recordPayment({ householdId: "h1", checkoutId: "cs_1", amountKr: 1000, at: later(5) }), "replay");

    const stored = await registry.household("h1");
    assert.equal(stored?.paid, true);
    assert.equal(stored?.people[0]?.gym?.status, "granted");
    assert.equal(stored?.people[1]?.gym, null);
    const queue = await registry.outbox(null, 10);
    assert.deepEqual(queue.map((e) => [e.householdId, e.personId, e.attempts, e.lastError]).sort(), [["h1", "h1-a", 0, null], ["h1", "h1-b", 0, null]]);
    assert.deepEqual(queue.map((e) => e.nextAttemptAt.toISOString()), [T0.toISOString(), T0.toISOString()], "the replay did not requeue");
  });

  test(`${name}: a door outcome is kept, and a key clears an earlier error`, async () => {
    const registry = await make();
    await registry.createHousehold(household("h1"));
    await registry.recordDoor("h1-a", { error: "Parakey create 500" });
    assert.equal((await registry.household("h1"))?.people[0]?.doorError, "Parakey create 500");
    await registry.recordDoor("h1-a", { keyId: "k1" });
    assert.deepEqual([(await registry.household("h1"))?.people[0]?.doorKeyId, (await registry.household("h1"))?.people[0]?.doorError], ["k1", null]);
  });

  test(`${name}: the receipt can be claimed once`, async () => {
    const registry = await make();
    await registry.createHousehold(household("h1"));
    assert.deepEqual([await registry.claimReceipt("h1"), await registry.claimReceipt("h1")], [true, false]);
  });

  test(`${name}: the follow-up is held by one caller, until it is given back or its time runs out`, async () => {
    const registry = await make();
    await registry.createHousehold(household("h1"));
    assert.equal(await registry.claimFollowUp("h1", T0, later(5)), true);
    assert.equal(await registry.claimFollowUp("h1", later(1), later(6)), false, "held");
    assert.equal(await registry.claimFollowUp("h1", later(6), later(11)), true, "a hold that ran out is taken over");
    await registry.releaseFollowUp("h1", later(5));
    assert.equal(await registry.claimFollowUp("h1", later(7), later(12)), false, "the old holder cannot give back the new one's hold");
    await registry.releaseFollowUp("h1", later(11));
    assert.equal(await registry.claimFollowUp("h1", later(7), later(12)), true, "given back by its holder");
  });

  test(`${name}: the outbox knows what is due, and settles each way`, async () => {
    const registry = await make();
    await registry.createHousehold(household("h1"));
    await registry.recordPayment({ householdId: "h1", checkoutId: "cs_1", amountKr: 1000, at: T0 });
    assert.equal((await registry.outbox(later(-1), 10)).length, 0, "nothing is due before it was queued");
    assert.equal((await registry.outbox(T0, 1)).length, 1, "the limit holds");
    const [first, second] = await registry.outbox(T0, 10);
    assert.ok(first && second);

    await registry.settleOutbox(first.id, { kind: "retry", at: later(5), error: "timeout" });
    assert.deepEqual((await registry.outbox(T0, 10)).map((e) => e.id), [second.id]);
    const retried = (await registry.outbox(later(5), 10)).find((e) => e.id === first.id);
    assert.deepEqual([retried?.attempts, retried?.lastError, retried?.nextAttemptAt.toISOString()], [1, "timeout", later(5).toISOString()]);

    await registry.settleOutbox(first.id, { kind: "delivered", ref: "rf-1", via: "api" });
    await registry.settleOutbox(second.id, { kind: "failed", error: "refused" });
    assert.equal((await registry.outbox(null, 10)).length, 0, "delivered and failed entries leave the queue");
    await registry.settleOutbox("no-such-entry", { kind: "failed", error: "x" });
  });

  test(`${name}: only unpaid households older than the limit are purged`, async () => {
    const registry = await make();
    await registry.createHousehold(household("old-unpaid", later(-3 * 24 * 60)));
    await registry.createHousehold(household("old-paid", later(-3 * 24 * 60)));
    await registry.createHousehold(household("new-unpaid", later(-60)));
    await registry.recordPayment({ householdId: "old-paid", checkoutId: "cs_1", amountKr: 1000, at: T0 });
    assert.equal(await registry.purgeUnpaid(later(-2 * 24 * 60)), 1);
    assert.equal(await registry.household("old-unpaid"), null);
    assert.ok(await registry.household("old-paid"));
    assert.ok(await registry.household("new-unpaid"));
    assert.equal((await registry.outbox(null, 10)).length, 2, "the paid household's queue is untouched");
  });
}

// ---------- SQLite only ----------

test("sqlite: the registry survives a restart, and a failed write leaves nothing behind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fff-api-"));
  try {
    const file = join(dir, "registry.db");
    const first = sqliteRegistry(file);
    await first.createHousehold(household("h1"));
    await first.recordPayment({ householdId: "h1", checkoutId: "cs_1", amountKr: 1000, at: T0 });

    // The second person's id collides with one already stored: the whole household must be refused.
    const clash = { ...household("h2"), people: [household("h2").people[0]!, { ...household("h2").people[1]!, id: "h1-a" }] };
    await assert.rejects(first.createHousehold(clash), /UNIQUE|constraint/i);
    assert.equal(await first.household("h2"), null, "no half-written household");
    first.close();

    const second = sqliteRegistry(file);
    assert.equal((await second.household("h1"))?.paid, true);
    assert.equal(await second.recordPayment({ householdId: "h1", checkoutId: "cs_1", amountKr: 1000, at: T0 }), "replay", "idempotent across restarts");
    assert.equal((await second.outbox(null, 10)).length, 2);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sqlite: the whole journey runs on it, from signup to the board's export", async () => {
  const registry = sqliteRegistry(":memory:");
  const payments = memoryPayments();
  const mailer = memoryMailer();
  let ids = 0;
  const deps: Deps = {
    club: assertClub({
      slug: "floda-forsfarare", name: "Floda Forsfarare", season: 2026, siteOrigin: "https://www.flodaforsfarare.se", formPath: "/form/", thanksPath: "/klart/",
      plans: [{ code: "senior", name: "Vuxen", priceKr: 450, household: false, gymBand: "adult" }],
      gymAdultKr: 400, juniorPct: 50, pensionerPct: 50, freeGymUnderAge: 12, stadgarUrl: null, privacyUrl: "https://www.flodaforsfarare.se/integritet/",
    }),
    manual: null, payments, door: memoryDoor(), registry, federation: idrottsarenanPending, outbox: memoryOutbox(), mailer,
    sealer: aesGcmSealer(randomBytes(32)), limiter: memoryLimiter(10), now: () => T0, newId: () => `id-${++ids}`, log: () => {}, alert: async () => {},
  };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
    handle(deps, new Request(`https://api.example${path}`, { method: "POST", headers, body: JSON.stringify(body) }), "203.0.113.7");

  const signup = await post("/api/signup", {
    slug: "floda-forsfarare", planCode: "senior", stadgarConsent: true, stadningConsent: true,
    people: [{ firstName: "Tolvan", lastName: "Tolvansson", personnummer: "19120211-9150", email: "tolvan@example.se", phone: "070-174 06 05", gym: true, tavlingslicens: false, wantsPaddling: false, paddlingGroups: [], guardianName: "", guardianContact: "" }],
  });
  assert.deepEqual(await signup.json(), { url: "https://checkout.stripe.com/c/pay/cs_id-1", totalKr: 850 });

  const paid = await post("/api/stripe/webhook", { eventId: "evt_1", checkoutId: "cs_id-1", householdId: "id-1", amountKr: 850, live: false }, { "stripe-signature": "signed" });
  assert.deepEqual(await paid.json(), { received: true });
  const stored = await registry.household("id-1");
  assert.deepEqual([stored?.paid, stored?.people[0]?.gym?.status, stored?.people[0]?.doorKeyId], [true, "granted", keyFor("tolvan@example.se")]);
  await drainMail(deps);
  assert.equal(mailer.sent.length, 1);

  assert.deepEqual(await deliver(deps), { delivered: 0, retried: 1, failed: 0 });
  assert.deepEqual(await exportPending(deps), { csv: "personnummer;fornamn;efternamn;epost;malsman;malsman_kontakt;sasong\n191202119150;Tolvan;Tolvansson;tolvan@example.se;;;2026\n", count: 1, unreadable: 0 });
  assert.equal((await registry.outbox(null, 10)).length, 0);
});
