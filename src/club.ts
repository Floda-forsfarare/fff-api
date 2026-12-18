/**
 * The club's configuration, shared by the local server (src/dev.ts) and the Worker (src/worker.ts).
 *
 * The membership fees are the annual meeting's: unchanged by the meeting of 2026, and in force
 * until the board decides new ones in 2027. The gym price is one for the whole season, also the
 * board's (2026-12-02), until it decides new ones. The next season goes on sale on 1 December
 * (seasonOnSale).
 */
import { assertClub, seasonOnSale } from "./pricing.ts";
import type { ClubConfig } from "./pricing.ts";

/** Where gym sessions are booked, at most an hour and a half each (Erik, 2026-12-17). */
export const GYM_BOOKING_URL = "https://www.supersaas.se/schedule/FFF_GYM/Bokning_gym";

/** Where members pay while payment is by hand. The club page on the site shows the same numbers. */
export const MANUAL_PAYMENT = { swish: "123 001 91 90", bankgiro: "344-4718" } as const;

export function clubConfig(siteOrigin: string, now: Date): ClubConfig {
  return assertClub({
    slug: "floda-forsfarare",
    name: "Floda Forsfarare",
    season: seasonOnSale(now),
    siteOrigin,
    formPath: "/foreningen/bli-medlem-i-floda-forsfarare/",
    thanksPath: "/foreningen/bli-medlem-i-floda-forsfarare/klart/",
    plans: [
      { code: "senior", name: "Vuxen", priceKr: 450, household: false, gymBand: "adult" },
      // The junior line is the gym's (under 20, src/pricing.ts), and 65 for pensioners: Erik's, 2026-12-01.
      { code: "junior", name: "Junior", priceKr: 300, household: false, gymBand: "junior", ages: { max: 19 } },
      { code: "pensionar", name: "Pensionär", priceKr: 300, household: false, gymBand: "pensioner", ages: { min: 65 } },
      { code: "familj", name: "Familj", priceKr: 600, household: true, gymBand: "adult" },
    ],
    // The board's gym prices (2026-12-02): 800 kr for adults and pensioners, 400 kr for juniors,
    // nothing below 12, who train only in an adult's company.
    gymAdultKr: 800,
    juniorPct: 50,
    pensionerPct: 0,
    freeGymUnderAge: 12,
    stadgarUrl: null,
    privacyUrl: "https://www.flodaforsfarare.se/integritet/",
  });
}

/** The club's paddling groups (Erik, 2026-12-03): the code the form sends, and the name the board reads. */
export const PADDLING_GROUPS: readonly { readonly code: string; readonly name: string }[] = [
  { code: "fors", name: "Fors" },
  { code: "strommare", name: "Strömmare" },
  { code: "vagare", name: "Vågare" },
  { code: "forsare", name: "Forsare" },
  { code: "kanotslalom", name: "Kanotslalom" },
  { code: "langfard", name: "Långfärd" },
  { code: "freestyle", name: "Freestyle" },
  { code: "multisport", name: "Multisport" },
];

/** The groups' names for the board's spreadsheet. A code no longer offered (a stored card signup) stays as it is. */
export const paddlingGroupNames = (codes: readonly string[]): string[] =>
  codes.map((code) => PADDLING_GROUPS.find((g) => g.code === code)?.name ?? code);
