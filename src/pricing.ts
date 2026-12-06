/**
 * What a membership costs, for one club: age is the season minus the birth year, and nothing a
 * visitor sends is ever a price. Gym access has one price for the whole season, whenever you join
 * (the board, 2026-12-01).
 */
import type { FeeLine } from "./ports.ts";

export type GymBand = "free" | "junior" | "adult" | "pensioner";

export type PlanConfig = {
  readonly code: string;
  readonly name: string;
  readonly priceKr: number;
  /** One payment covers the household, up to MAX_PEOPLE people. */
  readonly household: boolean;
  /** What an adult on this plan pays for the gym. Children are priced by age whatever the plan. */
  readonly gymBand: "adult" | "junior" | "pensioner";
  /**
   * Who may choose the plan, by the age turned during the season (the season minus the birth year),
   * both ends included. Without it, any age may.
   */
  readonly ages?: { readonly min?: number; readonly max?: number };
};

export type ClubConfig = {
  readonly slug: string;
  readonly name: string;
  /** The season on sale: a calendar year, the next one from December (seasonOnSale). */
  readonly season: number;
  /** The club site's origin, the only one allowed to call the API from a browser. */
  readonly siteOrigin: string;
  /** Paths on the club site: the form, and where a paid visitor lands. */
  readonly formPath: string;
  readonly thanksPath: string;
  readonly plans: readonly PlanConfig[];
  /** The adult gym price for the season, whatever month one joins. */
  readonly gymAdultKr: number;
  readonly juniorPct: number;
  readonly pensionerPct: number;
  /** Gym access is free below this age. */
  readonly freeGymUnderAge: number;
  readonly stadgarUrl: string | null;
  readonly privacyUrl: string;
};

export const MAX_PEOPLE = 8;
const JUNIOR_UNDER_AGE = 20;
const MINOR_UNDER_AGE = 18;

/** Refuse a configuration that would misprice: a missing price must never read as 0 kr. */
export function assertClub(club: ClubConfig): ClubConfig {
  const whole = (n: number): boolean => Number.isInteger(n) && n >= 0;
  if (!whole(club.gymAdultKr)) throw new Error("club: the gym price is whole kronor");
  if (club.plans.length === 0 || !club.plans.every((p) => whole(p.priceKr))) throw new Error("club: plans need whole prices");
  if (new Set(club.plans.map((p) => p.code)).size !== club.plans.length) throw new Error("club: plan codes must be unique");
  for (const { ages } of club.plans) {
    if (!ages) continue;
    const { min = 0, max = min } = ages;
    if (!whole(min) || !whole(max) || min > max || (ages.min === undefined && ages.max === undefined)) throw new Error("club: a plan's ages are whole years, the least first");
  }
  for (const pct of [club.juniorPct, club.pensionerPct]) if (!whole(pct) || pct > 100) throw new Error("club: a discount is 0 to 100 percent");
  if (new URL(club.siteOrigin).origin !== club.siteOrigin) throw new Error("club: siteOrigin must be an origin, without a path");
  return club;
}

/** A birth year of 0 means "not known yet" (a half-filled form asking for a quote): priced as an adult. */
const ageOf = (birthYear: number, season: number): number => (birthYear > 0 ? season - birthYear : Number.POSITIVE_INFINITY);

/** A guardian is required below 18. Separate from the price bands. */
export const isMinor = (birthYear: number, season: number): boolean => ageOf(birthYear, season) < MINOR_UNDER_AGE;

/**
 * The birth years a plan is open to in a season: born in `from` or later, in `until` or earlier.
 * A missing end is open. The offer shows these, and signup checks them.
 */
export function planBirthYears(plan: PlanConfig, season: number): { readonly from: number | null; readonly until: number | null } {
  return { from: plan.ages?.max === undefined ? null : season - plan.ages.max, until: plan.ages?.min === undefined ? null : season - plan.ages.min };
}

/** Why a plan is not open to someone born in `birthYear`, in the form's words; null when it is. */
export function planAgeRefusal(plan: PlanConfig, birthYear: number, season: number): string | null {
  const { from, until } = planBirthYears(plan, season);
  if ((from === null || birthYear >= from) && (until === null || birthYear <= until)) return null;
  const { min, max } = plan.ages ?? {};
  if (min !== undefined && max !== undefined) return `${plan.name} gäller den som fyller ${min} till ${max} år under ${season}, alltså född ${from} till ${until}.`;
  if (max !== undefined) return `${plan.name} gäller den som fyller högst ${max} år under ${season}, alltså född ${from} eller senare.`;
  return `${plan.name} gäller den som fyller minst ${min} år under ${season}, alltså född ${until} eller tidigare.`;
}

/** Age wins for children; adults take their plan's band. */
export function gymBand(club: ClubConfig, plan: PlanConfig, birthYear: number): GymBand {
  const age = ageOf(birthYear, club.season);
  if (age < club.freeGymUnderAge) return "free";
  return age < JUNIOR_UNDER_AGE ? "junior" : plan.gymBand;
}

export function gymPriceKr(club: ClubConfig, band: GymBand): number {
  if (band === "free") return 0;
  if (band === "adult") return club.gymAdultKr;
  return Math.round(club.gymAdultKr * (1 - (band === "junior" ? club.juniorPct : club.pensionerPct) / 100));
}

/**
 * The date in Europe/Stockholm. Servers run in UTC, and the first hour of a Swedish month or year
 * would otherwise count as the one before.
 */
export function stockholmDate(now: Date): { readonly year: number; readonly month: number; readonly day: number } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Stockholm", year: "numeric", month: "numeric", day: "numeric" }).formatToParts(now);
  const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return { year: part("year"), month: part("month"), day: part("day") };
}

/**
 * The season on sale: the next one from 1 December, so whoever joins in December pays for the
 * whole of next year and has the rest of December free, key included (the board, 2026-12-01).
 */
export function seasonOnSale(now: Date): number {
  const { year, month } = stockholmDate(now);
  return month === 12 ? year + 1 : year;
}

/**
 * The month a signup is recorded as (the card flow's registry keeps it), or null when the season
 * is over and nothing can be sold. Before the season year every signup counts as January: whoever
 * joins in December buys the whole of next year.
 */
export function signupMonth(season: number, now: Date): number | null {
  const { year, month } = stockholmDate(now);
  if (year < season) return 1;
  return year > season ? null : month;
}

/** Gym access always ends with the season. */
export const gymExpiry = (season: number): string => `${season}-12-31`;

export type FeePerson = {
  readonly firstName: string;
  readonly lastName: string;
  readonly birthYear: number;
  readonly gym: boolean;
  readonly tavlingslicens: boolean;
};

const BAND_LABEL: Record<GymBand, string> = { free: "barn", junior: "junior", adult: "vuxen", pensioner: "pensionär" };

/** The one source for the form's receipt, the checkout's line items and the receipt email. */
export function feeLines(club: ClubConfig, plan: PlanConfig, people: readonly FeePerson[]): FeeLine[] {
  const named = (what: string, p: FeePerson): string => `${what} ${p.firstName} ${p.lastName}`.replace(/\s+/g, " ").trim();
  const lines: FeeLine[] = [{ label: `Medlemskap ${plan.name} (säsong ${club.season})`, amountKr: plan.priceKr }];
  for (const p of people) {
    if (!p.gym) continue;
    const band = gymBand(club, plan, p.birthYear);
    lines.push({ label: `${named("Gymaccess", p)} (${BAND_LABEL[band]})`, amountKr: gymPriceKr(club, band) });
  }
  for (const p of people) if (p.tavlingslicens) lines.push({ label: named("Tävlingslicens", p), amountKr: 0 });
  return lines;
}

export const totalKr = (lines: readonly FeeLine[]): number => lines.reduce((sum, line) => sum + line.amountKr, 0);
