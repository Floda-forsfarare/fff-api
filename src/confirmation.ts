/**
 * What follows a confirmed signup, whichever checkout confirmed it (src/checkout.ts): first the
 * members' keys to the clubhouse (src/locks.ts), then the confirmation by mail. A signup paid
 * afterwards counts at once; one paid through a provider counts when the provider says it is paid.
 */
import type { Deps } from "./deps.ts";
import { grantMemberSeasonKeys } from "./locks.ts";
import type { KeyHolder, KeyOutcome } from "./locks.ts";
import type { PaymentReceipt, SignupConfirmation } from "./mail.ts";
import type { FeeLine } from "./ports.ts";

/** How the club takes payment, as its flag says: the member pays afterwards, or in a provider's checkout. */
export type PaymentFlow = "pay-after" | "provider";

/** A signup that counts: what the keys and the mail need, from either checkout. Never a personnummer. */
export type ConfirmedSignup = {
  readonly reference: string;
  readonly season: number;
  /** The one who signed up: the mail goes there. */
  readonly to: string;
  readonly lines: readonly FeeLine[];
  readonly totalKr: number;
  /** Whether anyone has gym access: the mail then says how the gym's code lock works. */
  readonly gym: boolean;
  /** One per address: every member gets a key, gym or not. */
  readonly holders: readonly KeyHolder[];
  readonly payment:
    | { readonly flow: "pay-after"; readonly swish: string; readonly bankgiro: string; readonly payLaterBy: string | null }
    | { readonly flow: "provider" };
};

export type AfterConfirmation = {
  /** Keeps what the keys came to (a provider's registry), before the mail. Must not reject. */
  readonly keep?: (keys: readonly KeyOutcome[]) => Promise<void>;
  /**
   * Whether this is the first time the signup is confirmed: a provider may deliver its word twice,
   * and the mail goes out once. The keys are asked for every time, since that step is repeatable.
   */
  readonly firstTime?: () => Promise<boolean>;
};

/**
 * The keys, then the mail. Rejects only if the mail cannot be queued; the keys never reject, and
 * what they could not do is told to a person by the lock step itself.
 */
export async function afterConfirmation(deps: Deps, signup: ConfirmedSignup, options: AfterConfirmation = {}): Promise<void> {
  const keys = await grantMemberSeasonKeys(deps, signup);
  await options.keep?.(keys);
  if (await (options.firstTime ?? (async () => true))()) await queueConfirmation(deps, signup);
}

/** The confirmation in the outbox, in the form its flow calls for. The drain (src/mail.ts) sends it. */
export async function queueConfirmation({ club, outbox, newId }: Deps, signup: ConfirmedSignup): Promise<void> {
  const common = { club: club.name, season: signup.season, lines: signup.lines, totalKr: signup.totalKr, gym: signup.gym };
  if (signup.payment.flow === "pay-after") {
    const { swish, bankgiro, payLaterBy } = signup.payment;
    const payload: SignupConfirmation = { ...common, swish, bankgiro, reference: signup.reference, payLaterBy };
    await outbox.enqueue({ id: newId(), to: signup.to, template: "signup-confirmation", payload });
    return;
  }
  const payload: PaymentReceipt = common;
  await outbox.enqueue({ id: newId(), to: signup.to, template: "payment-receipt", payload });
}
