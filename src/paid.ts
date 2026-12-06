/**
 * The payment webhook: paid means member, and paid means the door opens. Payment is the only gate.
 *
 * Two properties to keep:
 *
 * Idempotency lives in the registry (the checkout id is unique), not in a check here. The
 * provider retries, and a replay must never record the money twice. Everything after the payment
 * is written to be repeatable, so a replay finishes whatever an earlier delivery did not.
 *
 * Nothing after the payment may fail the request. Once the payment is recorded, answering 500
 * asks for a redelivery of something already handled. The door and the receipt are best effort:
 * a failure there is told to a human, not retried by the payment provider. The one exception is a
 * delivery that finds another one doing the door and receipt step: it answers 503 on purpose, so
 * the provider delivers again once that step is done.
 */
import { confirmedHousehold, referenceOf } from "./checkout.ts";
import { paddlingGroupNames } from "./club.ts";
import { afterConfirmation } from "./confirmation.ts";
import type { Deps, Reply } from "./deps.ts";
import type { KeyOutcome } from "./locks.ts";
import { scrub } from "./log.ts";
import { InvalidSignature } from "./ports.ts";
import type { Household, PaidEvent } from "./ports.ts";

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function paid(deps: Deps, rawBody: string, signature: string): Promise<Reply> {
  const { payments, registry, alert, log } = deps;
  const now = deps.now();

  let event: PaidEvent | null;
  try {
    event = payments.paidEvent(rawBody, signature, now);
  } catch (error) {
    if (error instanceof InvalidSignature) return { status: 400, body: { error: "invalid signature" } };
    throw error;
  }
  if (!event) return { status: 200, body: { received: true } };

  // A test event reaching a live deployment (or the reverse) is a configuration fault, not a payment.
  if (event.live !== payments.live) return { status: 200, body: { received: true, ignored: "livemode mismatch" } };

  // If this throws, the reply is a 500 and the provider delivers again: nothing is recorded yet.
  const outcome = await registry.recordPayment({ householdId: event.householdId, checkoutId: event.checkoutId, amountKr: event.amountKr, at: now });
  if (outcome === "unknown-household") {
    await alert("Payment could not be recorded", `No household ${event.householdId} (event ${event.eventId}). Checkout ${event.checkoutId} for ${event.amountKr} kr is UNRECORDED and needs a human.`);
    return { status: 200, body: { received: true, ignored: "unknown household" } };
  }
  log("info", "payment.recorded", { householdId: event.householdId, checkoutId: event.checkoutId, amountKr: event.amountKr, replay: outcome === "replay" });

  // One delivery at a time does the door and receipt step: "has no key yet, so create one" spans a
  // network call, and two at once would both create one. The hold lives in the registry, since two
  // deliveries can reach different Worker isolates. A delivery that finds it held is asked to come
  // back: its retry is a replay, and the step is written to be repeated.
  const until = new Date(now.getTime() + FOLLOW_UP_HOLD_MS);
  if (!(await registry.claimFollowUp(event.householdId, now, until))) return { status: 503, body: { received: true, busy: true } };
  try {
    await followUp(deps, event);
  } catch (error) {
    // Only an `alert` that rejects against its contract gets here.
    log("error", "paid.follow_up_failed", { householdId: event.householdId, error: message(error) });
  } finally {
    // If this fails, the hold runs out by itself.
    await registry.releaseFollowUp(event.householdId, until).catch(() => undefined);
  }

  return { status: 200, body: outcome === "replay" ? { received: true, replay: true } : { received: true } };
}

/** Long enough for the slowest door and receipt step (a few Parakey calls with their timeouts). */
const FOLLOW_UP_HOLD_MS = 5 * 60_000;

/**
 * Everything after the payment is recorded: the signup now counts, so afterConfirmation gives every
 * member the clubhouse key and queues the receipt, and the board gets its rows. A failure here is
 * told to a human; it rejects only if `alert` does.
 */
async function followUp(deps: Deps, event: PaidEvent): Promise<void> {
  const { registry, alert } = deps;
  let household: Household | null = null;
  // Once per household, for whichever delivery gets here first: the receipt and the board's rows.
  let first = false;
  try {
    household = await registry.household(event.householdId);
    if (!household) return;
    if (household.totalKr !== event.amountKr) {
      await alert("Paid amount differs from the signup", `Household ${household.id}: expected ${household.totalKr} kr, checkout ${event.checkoutId} paid ${event.amountKr} kr.`);
    }
    const paidHousehold = household;
    await afterConfirmation(deps, confirmedHousehold(paidHousehold), {
      keep: (keys) => keepKeys(deps, paidHousehold, keys),
      firstTime: async () => (first = await registry.claimReceipt(paidHousehold.id)),
    });
  } catch (error) {
    await alert("A paid signup needs attention", `Household ${event.householdId} is paid, but the key or receipt step failed: ${scrub(message(error))}`);
  } finally {
    // The claim is spent once taken, so a failed receipt must not also skip the board's rows.
    if (first && household) await writeForBoard(deps, household);
  }
}

/**
 * Store what the keys came to on everyone at each address: a replay then finds the key and asks for
 * none, and a failed key is kept for whoever looks. A failure here is told to a human, and holds back
 * neither the receipt nor the rows.
 */
async function keepKeys({ registry, alert }: Deps, household: Household, keys: readonly KeyOutcome[]): Promise<void> {
  try {
    const primaryEmail = household.people.find((p) => p.primary)?.email ?? "";
    for (const { address, result } of keys) {
      const outcome = result === null ? { error: "no answer from Parakey in time" } : result.ok ? { keyId: result.keyId } : { error: scrub(result.error) };
      for (const p of household.people) {
        if ((p.email ?? primaryEmail).trim().toLowerCase() !== address) continue;
        if ("keyId" in outcome ? p.doorKeyId === outcome.keyId : p.doorKeyId) continue;
        await registry.recordDoor(p.id, outcome);
      }
    }
  } catch (error) {
    await alert("A paid signup needs attention", `Household ${household.id} is paid, but the door step failed: ${scrub(message(error))}`);
  }
}

const stockholmDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Stockholm" });

/**
 * The paid household as rows in the board's spreadsheet, the same columns as a signup paid by hand,
 * with "Betald" filled in. Best effort, like the door: a failure is told to a human, who can add the
 * rows from the registry.
 */
async function writeForBoard({ board, club, sealer, alert, now }: Deps, household: Household): Promise<void> {
  if (!board) return;
  const primaryEmail = household.people.find((p) => p.primary)?.email ?? null;
  try {
    await board.accept({
      reference: referenceOf(household.id),
      season: household.season,
      planName: club.plans.find((plan) => plan.code === household.planCode)?.name ?? household.planCode,
      receivedAt: household.createdAt,
      totalKr: household.totalKr,
      payLaterBy: null,
      paid: `Stripe ${stockholmDay.format(now())}`,
      people: household.people.map((p) => ({
        primary: p.primary,
        firstName: p.firstName,
        lastName: p.lastName,
        personnummer: sealer.open(p.personnummerSealed, p.id),
        email: p.email,
        phone: p.phone,
        guardianName: p.guardianName,
        guardianContact: p.guardianContact,
        paddlingGroups: paddlingGroupNames(p.paddlingGroups),
        tavlingslicens: p.tavlingslicens,
        gymKr: p.gym?.priceKr ?? null,
        // Everyone gets the clubhouse key, gym or not (the board, 2026-12-01).
        keyEmail: p.email ?? primaryEmail,
      })),
    });
  } catch (error) {
    await alert("A paid signup is missing from the spreadsheet", `Household ${household.id} is paid by card, but its rows could not be written: ${scrub(message(error))}. Add them by hand.`);
  }
}
