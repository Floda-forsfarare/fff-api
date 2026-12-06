/**
 * How a signup is paid, as the club's flag (PAYMENT) chooses: the member pays afterwards by Swish
 * or bankgiro (`bankSwish`), or in a payment provider's checkout (`stripe`). Each decides when the
 * signup counts, and then hands it to afterConfirmation (src/confirmation.ts), which is the same for
 * both: the keys, then the mail.
 */
import { createHash } from "node:crypto";

import { paddlingGroupNames } from "./club.ts";
import { afterConfirmation } from "./confirmation.ts";
import type { ConfirmedSignup, PaymentFlow } from "./confirmation.ts";
import type { Deps, Reply } from "./deps.ts";
import { keyNameForAddress } from "./locks.ts";
import { scrub } from "./log.ts";
import type { FeeLine, Household, IntakeSignup, Person } from "./ports.ts";
import { gymBand, gymExpiry, gymPriceKr, stockholmDate, totalKr } from "./pricing.ts";
import type { PlanConfig } from "./pricing.ts";
import type { ValidPerson } from "./signup.ts";

/** A signup that has passed every check and been priced: what a checkout starts from. */
export type PricedSignup = {
  readonly plan: PlanConfig;
  readonly people: readonly ValidPerson[];
  readonly lines: readonly FeeLine[];
  /** The month it is recorded as (signupMonth). */
  readonly month: number;
  /** The one who signed up: the confirmation goes there, and the key of anyone under 18 without one. */
  readonly primaryEmail: string;
  /** Whether the member asked to pay later; only a checkout that pays afterwards can offer it. */
  readonly payLater: boolean;
  readonly now: Date;
};

export type Checkout = {
  readonly flow: PaymentFlow;
  start(deps: Deps, signup: PricedSignup): Promise<Reply>;
};

/** The club's checkout: the flag is wired as `deps.manual` for Swish and bankgiro, else a provider's. */
export const checkoutOf = (deps: Deps): Checkout => (deps.manual ? bankSwish : stripe);

/** A short code for the payment: derived from a random id, so it says nothing about who pays. */
export const referenceOf = (id: string): string => `FFF-${createHash("sha256").update(id).digest("hex").slice(0, 8).toUpperCase()}`;

/**
 * The last day to pay for someone who asks to pay later: 28 January, offered from 1 December, when
 * the next season goes on sale (seasonOnSale), until that day. The rest of the year the choice does
 * not exist.
 */
export function payLaterBy(now: Date): string | null {
  const { year, month, day } = stockholmDate(now);
  if (month === 12) return `${year + 1}-01-28`;
  return month === 1 && day <= 28 ? `${year}-01-28` : null;
}

/** One key per address, the address lowercased, so the same address however typed is one key. */
const holdersOf = (addresses: readonly string[], name: (address: string) => string): ConfirmedSignup["holders"] =>
  [...new Set(addresses.map((a) => a.trim().toLowerCase()).filter(Boolean))].map((address) => ({ address, name: name(address), keyId: null }));

const gymKrOf = (signup: PricedSignup, deps: Deps) => (birthYear: number): number => gymPriceKr(deps.club, gymBand(deps.club, signup.plan, birthYear));

/**
 * The member pays afterwards, by Swish or bankgiro, and the board checks it by hand. The signup
 * counts once the board's registry (its spreadsheet) has it: the keys come at once, before payment,
 * the board's choice (DECISIONS.md, 2026-11-30). Nothing is stored here.
 */
export const bankSwish: Checkout = {
  flow: "pay-after",
  async start(deps, signup) {
    const { club, manual, alert, log } = deps;
    if (!manual) throw new Error("bankSwish without manual payment configured");
    const later = signup.payLater ? payLaterBy(signup.now) : null;
    const gymKr = gymKrOf(signup, deps);
    const intake: IntakeSignup = {
      reference: referenceOf(deps.newId()),
      season: club.season,
      planName: signup.plan.name,
      receivedAt: signup.now,
      totalKr: totalKr(signup.lines),
      payLaterBy: later,
      people: signup.people.map((p, i) => ({
        primary: i === 0,
        firstName: p.firstName,
        lastName: p.lastName,
        personnummer: p.personnummer,
        email: p.email,
        phone: p.phone,
        guardianName: p.guardianName,
        guardianContact: p.guardianContact,
        paddlingGroups: paddlingGroupNames(p.paddlingGroups),
        tavlingslicens: p.tavlingslicens,
        gymKr: p.gym ? gymKr(p.birthYear) : null,
        // Everyone gets the clubhouse key, gym or not (the board, 2026-12-01).
        keyEmail: p.email ?? signup.primaryEmail,
      })),
    };
    try {
      await manual.intake.accept(intake);
    } catch (error) {
      log("error", "intake.failed", { reference: intake.reference, error: error instanceof Error ? error.message : String(error) });
      return { status: 502, body: { errors: ["Anmälan kunde inte tas emot just nu. Försök igen om en stund."] } };
    }
    log("info", "signup.received", { reference: intake.reference, people: intake.people.length, totalKr: intake.totalKr, payLater: later !== null });

    // Only once the board's rows exist: a key with no signup behind it would be nobody's to follow up.
    // Handed on to outlive the answer, which waits for neither the keys nor the mail: the rows are the
    // signup, and the page shows the member the same details.
    const confirmed: ConfirmedSignup = {
      reference: intake.reference,
      season: intake.season,
      to: signup.primaryEmail,
      lines: signup.lines,
      totalKr: intake.totalKr,
      gym: intake.people.some((p) => p.gymKr !== null),
      holders: holdersOf(intake.people.map((p) => p.keyEmail ?? ""), keyNameForAddress),
      payment: { flow: "pay-after", swish: manual.swish, bankgiro: manual.bankgiro, payLaterBy: later },
    };
    const after = afterConfirmation(deps, confirmed).catch((error: unknown) =>
      // A timeout is the client's alone: the insert may still have been committed, and then the drain
      // sends the mail. So the alert says "may not", and where to look before mailing by hand.
      alert(
        "A signup confirmation may not have been queued",
        `Signup ${intake.reference} is in the registry, but queueing its mail failed: ${scrub(error instanceof Error ? error.message : String(error))}. Look for the reference in email_outbox before sending a confirmation by hand.`,
      ).catch(() => undefined),
    );
    deps.background?.(after);
    // How to pay is part of the answer, decided now: the page must not show what an offer said earlier.
    return { status: 200, body: { reference: intake.reference, totalKr: intake.totalKr, swish: manual.swish, bankgiro: manual.bankgiro, payLaterBy: later } };
  },
};

/**
 * The member pays in the provider's checkout (Stripe). The checkout is created first, so a provider
 * failure leaves no rows; the household is then written in one transaction, unpaid. The signup
 * counts when the provider's webhook says it is paid (src/paid.ts), and only then come the keys and
 * the receipt. Nobody pays later here.
 */
export const stripe: Checkout = {
  flow: "provider",
  async start(deps, signup) {
    const { club, payments, registry, sealer } = deps;
    const gymKr = gymKrOf(signup, deps);
    const household: Household = {
      id: deps.newId(),
      season: club.season,
      planCode: signup.plan.code,
      signupMonth: signup.month,
      lines: signup.lines,
      totalKr: totalKr(signup.lines),
      paid: false,
      createdAt: signup.now,
      people: signup.people.map((p, i): Person => {
        const id = deps.newId();
        return {
          id,
          primary: i === 0,
          firstName: p.firstName,
          lastName: p.lastName,
          birthYear: p.birthYear,
          email: p.email,
          phone: p.phone,
          personnummerSealed: sealer.seal(p.personnummer, id),
          guardianName: p.guardianName,
          guardianContact: p.guardianContact,
          tavlingslicens: p.tavlingslicens,
          paddlingGroups: p.paddlingGroups,
          gym: p.gym ? { priceKr: gymKr(p.birthYear), status: "pending", expiresOn: gymExpiry(club.season) } : null,
          doorKeyId: null,
          doorError: null,
        };
      }),
    };

    let checkoutUrl: string;
    try {
      const checkout = await payments.createCheckout({
        householdId: household.id,
        lines: signup.lines.filter((line) => line.amountKr > 0),
        email: signup.primaryEmail,
        successUrl: `${club.siteOrigin}${club.thanksPath}`,
        cancelUrl: `${club.siteOrigin}${club.formPath}?avbruten=1#anmalan`,
      });
      checkoutUrl = checkout.url;
    } catch (error) {
      deps.log("error", "checkout.failed", { householdId: household.id, error: error instanceof Error ? error.message : String(error) });
      return { status: 502, body: { errors: ["Betalningen kunde inte startas. Försök igen om en stund."] } };
    }

    await registry.createHousehold(household);
    deps.log("info", "signup.created", { householdId: household.id, planCode: household.planCode, people: household.people.length, totalKr: household.totalKr });
    return { status: 200, body: { url: checkoutUrl, totalKr: household.totalKr } };
  },
};

/**
 * A paid household as a confirmed signup: one key per address, named after the address as with
 * payment by hand, so an address that already has a key (from a signup paid by hand, or another
 * household) finds it in Parakey instead of getting a second.
 */
export function confirmedHousehold(household: Household): ConfirmedSignup {
  const primaryEmail = household.people.find((p) => p.primary)?.email ?? "";
  const addresses = household.people.map((p) => (p.email ?? primaryEmail).trim().toLowerCase());
  const holders = holdersOf(addresses, keyNameForAddress).map((holder) => ({
    ...holder,
    // A key already made for anyone at the address is the key for all of them: a replay asks for none.
    keyId: household.people.find((p, i) => addresses[i] === holder.address && p.doorKeyId)?.doorKeyId ?? null,
  }));
  return {
    reference: referenceOf(household.id),
    season: household.season,
    to: primaryEmail,
    lines: household.lines,
    totalKr: household.totalKr,
    gym: household.people.some((p) => p.gym !== null),
    holders,
    payment: { flow: "provider" },
  };
}
