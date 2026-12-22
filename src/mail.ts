/**
 * Transactional mail: what each template says, and the drain that sends the outbox.
 *
 * Nothing in the service sends mail directly. A use case puts a message in the outbox, and
 * `drainMail` hands it to the provider: right after the answer, in the invocation that queued it
 * (`queueThenSend`), and every hour for retries. A message is rendered from its stored
 * payload at every attempt, so a retry sends the very same request and the provider's idempotency
 * key (the outbox id) can recognise it.
 *
 * Resend's free plan sends 100 messages per UTC day; the drain stops short of that and leaves the
 * rest for the next day. Mass mailings to members never go through here: the board sends those
 * from Idrottsarenan.
 */
import type { Deps } from "./deps.ts";
import { scrub } from "./log.ts";
import { escapeHtml, LOGO, renderHtml } from "./mail-html.ts";
import type { Guide } from "./mail-html.ts";
import { MailRefused } from "./ports.ts";
import type { InlineImage, MailOutbox } from "./ports.ts";

export const MAIL_FROM = "Floda Forsfarare <noreply@flodaforsfarare.se>";
export const MAIL_REPLY_TO = "info@flodaforsfarare.se";

/** Resend's free plan allows 100 a day (sent and received); the margin is for mail sent from its dashboard. */
export const DAILY_BUDGET = 95;
export const MAX_ATTEMPTS = 8;
const BATCH = 20;
const LEASE_MS = 10 * 60_000;
const KEEP_DAYS = 30;

/**
 * One minute after the first failure, doubling, at most six hours. The Worker drains hourly, and
 * after an invocation that queued mail, which rounds each wait up to the next drain: eight attempts
 * span about eight hours, longer if sending is paused meanwhile, since a pause costs no attempt.
 */
export const mailRetryDelayMs = (attempts: number): number => Math.min(6 * 3_600_000, 60_000 * 2 ** Math.max(0, attempts - 1));

// ---------- Templates ----------

type Line = { readonly label: string; readonly amountKr: number };

/** What a signup paid by hand is confirmed with. Never a personnummer. */
export type SignupConfirmation = {
  readonly club: string;
  readonly season: number;
  readonly lines: readonly Line[];
  readonly totalKr: number;
  readonly swish: string;
  readonly bankgiro: string;
  readonly reference: string;
  /** YYYY-MM-DD, or null when the member pays now. */
  readonly payLaterBy: string | null;
  /**
   * Whether anyone in the signup has gym access. Its presence also says the signup gave everyone
   * the clubhouse key, so the mail tells how to get in: a payload queued before 2026-12-01 lacks it
   * and is sent as it was written.
   */
  readonly gym: boolean;
};

/** The receipt after a card payment. */
export type PaymentReceipt = {
  readonly club: string;
  readonly season: number;
  readonly lines: readonly Line[];
  readonly totalKr: number;
  /** As on SignupConfirmation: whether anyone has gym access, and by its presence that everyone has a key. Absent on a receipt queued before 2026-12-05. */
  readonly gym?: boolean;
};

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** A payload is read back from the database: every field is checked, and a bad one fails the message for good. */
function field<T>(payload: Json, key: string, ok: (value: unknown) => value is T): T {
  const value = payload[key];
  if (!ok(value)) throw new MailRefused(`payload.${key} is malformed`);
  return value;
}
const isText = (value: unknown): value is string => typeof value === "string";
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isWhole = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);
const isDateOrNull = (value: unknown): value is string | null => value === null || (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value));
const isLines = (value: unknown): value is Line[] => Array.isArray(value) && value.every((line) => isRecord(line) && isText(line["label"]) && isWhole(line["amountKr"]));

const kr = (amount: number): string => `${amount} kr`;
const rows = (lines: readonly Line[]): string => lines.map((line) => `${line.label}: ${kr(line.amountKr)}`).join("\n");
const swedishDate = (isoDate: string): string => new Intl.DateTimeFormat("sv-SE", { timeZone: "UTC", day: "numeric", month: "long" }).format(new Date(`${isoDate}T12:00:00Z`));

/**
 * How to get into the clubhouse with Parakey, for a confirmed signup: in the confirmation of a signup
 * paid by hand and in a card receipt, whenever the payload carries `gym`. Parakey sends its own
 * invitation only to an address it has no account for (proven against the club's door, 2026-07-12);
 * an existing account just finds the key in the app. With gym, the code of the gym's lock comes too,
 * when the Worker has one (GYM_CODE), and where sessions are booked, when it has that
 * (GYM_BOOKING_URL): only members are to have the calendar's address (Erik, 2026-12-19).
 */
function keyGuide(season: number, gym: boolean, gymCode: string | undefined, gymBookingUrl: string | undefined): Guide {
  return {
    heading: "Så kommer du in i klubbhuset",
    before: [
      "Klubbhuset öppnas med appen Parakey. Nyckeln kommer till e-postadressen som angavs för var och en i anmälan, och till din för den som är under 18 utan egen adress.",
      "Är du ny i Parakey:",
    ],
    steps: [
      "Vänta på inbjudan från Parakey. Den kommer i ett eget mejl. Du kan inte skapa ett konto själv.",
      "Öppna inbjudan i telefonen och ladda ner appen via länken i den (gratis i App Store och Google Play). Då är du inloggad direkt.",
      "Vid dörren: öppna appen och tryck på låsets namn. Grönt betyder att dörren är öppen. Gult betyder att du ska gå närmare och försöka igen.",
    ],
    after: [
      "Har du redan Parakey kommer ingen inbjudan: nyckeln dyker upp i appen.",
      `Nyckeln gäller till och med 31 december ${season}.`,
      ...(gym
        ? [
            gymCode
              ? `Gymmet i klubbhuset har ett eget kodlås. Koden är ${gymCode}. Löpande information om gymmet kommer i gymmets Messenger-grupp.`
              : "Gymmet i klubbhuset har ett eget kodlås. Koden och löpande information om gymmet kommer i gymmets Messenger-grupp.",
            ...(gymBookingUrl ? [`Gympass på högst en och en halv timme bokas i gymmets bokningskalender: ${gymBookingUrl}`] : []),
          ]
        : []),
      "Kommer ingen inbjudan, eller syns ingen nyckel i appen? Svara på det här mejlet.",
    ],
  };
}

const guideText = (guide: Guide): string =>
  `${guide.heading}\n\n${guide.before.join("\n")}\n${guide.steps.map((step, i) => `${i + 1}. ${step}`).join("\n")}\n\n${guide.after.join("\n")}`;

export type Rendered = { readonly subject: string; readonly text: string; readonly html: string; readonly inline: readonly InlineImage[] };

/**
 * The subject, text and HTML of a queued message, all from its payload, so every attempt sends the
 * same request. Throws MailRefused for an unknown template or a payload that does not fit it.
 * `gymCode` is the gym's code as the Worker has it when the mail is sent, not when it was queued: a
 * new code reaches every mail still waiting. So does `gymBookingUrl`, the booking calendar's address.
 */
export function render(template: string, payload: unknown, gymCode?: string, gymBookingUrl?: string): Rendered {
  if (!isRecord(payload)) throw new MailRefused("payload is not an object");
  if (template === "fault-report") return faultReportMail(payload);
  const club = field(payload, "club", isText);
  const season = field(payload, "season", isWhole);
  const lines = field(payload, "lines", isLines);
  const totalKr = field(payload, "totalKr", isWhole);

  if (template === "signup-confirmation") {
    const later = field(payload, "payLaterBy", isDateOrNull);
    const when = later ? `Betala senast ${swedishDate(later)}.` : "Betala så snart du kan: medlemskapet gäller när betalningen har kommit in.";
    const payment = { swish: field(payload, "swish", isText), bankgiro: field(payload, "bankgiro", isText), reference: field(payload, "reference", isText), when };
    // Absent on a payload queued before keys went to everyone: that mail is sent without the guide.
    const gym = payload["gym"] === undefined ? undefined : field(payload, "gym", isBoolean);
    const guide = gym === undefined ? undefined : keyGuide(season, gym, gymCode, gymBookingUrl);
    const subject = `Din anmälan till ${club} ${season}`;
    const closing = "Har du frågor? Svara på det här mejlet.";
    return {
      subject,
      text:
        `Tack för din anmälan till ${club}!\n\n${rows(lines)}\n\nSumma: ${kr(totalKr)}\n\n` +
        `Swish: ${payment.swish}\nBankgiro: ${payment.bankgiro}\nAnge referens: ${payment.reference}\n\n` +
        `${when}\n\n${guide ? `${guideText(guide)}\n\n` : ""}${closing}`,
      html: renderHtml({ title: subject, heading: "Tack för din anmälan!", intro: `Välkommen till ${club}. Här är det du har anmält och hur du betalar.`, lines, totalKr, payment, ...(guide ? { guide } : {}), closing }),
      inline: [LOGO],
    };
  }
  if (template === "payment-receipt") {
    // Absent on a receipt queued before keys went to everyone: that mail is sent as it was written.
    const gym = payload["gym"] === undefined ? undefined : field(payload, "gym", isBoolean);
    const guide = gym === undefined ? undefined : keyGuide(season, gym, gymCode, gymBookingUrl);
    const subject = `Kvitto: medlemskap i ${club} ${season}`;
    const closing = guide ? "Har du frågor? Svara på det här mejlet." : "Har du betalat för gymmet kommer nyckeln i ett eget mejl från Parakey.";
    return {
      subject,
      text: `Tack för din betalning och välkommen till ${club}!\n\n${rows(lines)}\n\nSumma: ${kr(totalKr)}\n\n${guide ? `${guideText(guide)}\n\n` : ""}${closing}`,
      html: renderHtml({ title: subject, heading: "Tack för din betalning!", intro: `Välkommen till ${club}! Här är det du har betalat för.`, lines, totalKr, ...(guide ? { guide } : {}), closing }),
      inline: [LOGO],
    };
  }
  throw new MailRefused(`unknown template ${template}`);
}

const isTextOrNull = (value: unknown): value is string | null => value === null || typeof value === "string";
const isUrls = (value: unknown): value is string[] => Array.isArray(value) && value.every((url) => typeof url === "string" && /^https?:\/\/\S+$/.test(url));

/**
 * A new fault report from the clubhouse, to the board (src/reports.ts). Plain, with no logo: it is
 * the club's own mail.
 * The reporter's name and email are in it when given, and the photos as links.
 */
function faultReportMail(payload: Json): Rendered {
  const reference = field(payload, "reference", isText);
  const what = field(payload, "what", isText);
  const description = field(payload, "description", isText);
  const photoUrls = field(payload, "photoUrls", isUrls);
  const name = field(payload, "name", isTextOrNull);
  const email = field(payload, "email", isTextOrNull);
  // Absent on a mail queued before the form had the choice: those are all listed.
  const listed = payload["listed"] === undefined || field(payload, "listed", isBoolean);
  const reporter = name || email ? `Anmäld av: ${[name, email].filter(Boolean).join(", ")}` : "Anmälaren lämnade inget namn eller e-post.";
  const onPage = listed
    ? 'Status "Åtgärdad" eller "Dold" tar bort anmälan från sidan med felanmälningar.'
    : 'Anmälaren har valt att anmälan inte ska visas på sidan med felanmälningar: kolumnen "Visas på sidan" står på "Nej".';
  const sheet = `Sätt status i kalkylarket Felanmälan, fliken Felanmälningar. ${onPage}`;
  const subject = `Felanmälan: ${what}`;
  const p = (body: string): string => `<p style="margin:0 0 12px;">${body}</p>`;
  const link = (url: string): string => `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`;
  return {
    subject,
    text:
      `En ny felanmälan i klubbhuset, ${reference}.\n\nVad: ${what}\n` +
      `Beskrivning: ${description || "ingen"}\n\n${photoUrls.length > 0 ? `Bilder:\n${photoUrls.join("\n")}` : "Inga bilder."}\n\n${reporter}\n\n${sheet}`,
    html:
      `<!doctype html><html lang="sv"><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>` +
      `<body style="margin:0;padding:24px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#1f2a33;">` +
      p(`En ny felanmälan i klubbhuset, <strong>${escapeHtml(reference)}</strong>.`) +
      p(`Vad: ${escapeHtml(what)}`) +
      p(`Beskrivning: ${description ? escapeHtml(description).replaceAll("\n", "<br>") : "ingen"}`) +
      p(photoUrls.length > 0 ? `Bilder:<br>${photoUrls.map(link).join("<br>")}` : "Inga bilder.") +
      p(escapeHtml(reporter)) +
      p(escapeHtml(sheet)) +
      `</body></html>`,
    inline: [],
  };
}

// ---------- The drain ----------

const startOfUtcDay = (at: Date): Date => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));

export type Drained = { readonly sent: number; readonly retried: number; readonly failed: number; readonly paused: boolean };

/** One pass over what is due. Meant for a schedule (hourly); safe beside signups and beside another drain. */
export async function drainMail({ outbox, mailer, alert, log, now: clock, gymCode, gymBookingUrl }: Deps): Promise<Drained> {
  const now = clock();
  const tally = { sent: 0, retried: 0, failed: 0, paused: false };
  const room = DAILY_BUDGET - (await outbox.usedSince(startOfUtcDay(now)));
  if (room <= 0) {
    log("warn", "mail.daily_budget_used", { budget: DAILY_BUDGET });
    return { ...tally, paused: true };
  }

  const due = await outbox.claim(now, Math.min(BATCH, room), new Date(now.getTime() + LEASE_MS));
  for (const [i, mail] of due.entries()) {
    try {
      const { subject, text, html, inline } = render(mail.template, mail.payload, gymCode, gymBookingUrl);
      await mailer.send({ to: mail.to, subject, text, html, inline, idempotencyKey: `email_outbox/${mail.id}` });
      await outbox.sent(mail.id, clock());
      tally.sent++;
    } catch (error) {
      // The provider's words may quote the address back: scrubbed before they are stored or sent on.
      const reason = scrub(error instanceof Error ? error.message : String(error));
      if (error instanceof MailRefused && error.retryAt) {
        // Sending is paused: this message and the rest of the batch wait, and lose no attempt for it.
        for (const rest of due.slice(i)) await outbox.retry(rest.id, error.retryAt, reason, false);
        tally.retried += due.length - i;
        tally.paused = true;
        // A quota or a rate limit passes by itself; anything else (a key, a domain) needs a person.
        log(/quota|rate_limit/.test(reason) ? "warn" : "error", "mail.paused", { until: error.retryAt.toISOString(), waiting: due.length - i, error: reason });
        break;
      }
      if (error instanceof MailRefused || mail.attempts >= MAX_ATTEMPTS) {
        await outbox.failed(mail.id, reason);
        await alert("A mail could not be sent", `Outbox ${mail.id} (${mail.template}) failed after ${mail.attempts} attempts: ${reason}`);
        tally.failed++;
      } else {
        await outbox.retry(mail.id, new Date(now.getTime() + mailRetryDelayMs(mail.attempts)), reason, true);
        tally.retried++;
      }
    }
  }
  if (due.length > 0) log(tally.failed > 0 ? "error" : "info", "mail.drained", tally);
  return tally;
}

/**
 * The outbox for one invocation, and one drain if that invocation queued anything. The Worker calls
 * `sendQueued` once its answer is out and its background work has settled, so a new message is
 * normally sent within seconds rather than at the next hourly drain; from there it is handled like
 * any other message (`drainMail`). An invocation that queued nothing never touches the database for
 * it, so the database can sleep between signups (Neon's free compute).
 */
export function queueThenSend(outbox: MailOutbox): { readonly outbox: MailOutbox; readonly sendQueued: (deps: Deps) => Promise<Drained | null> } {
  let queued = false;
  return {
    outbox: {
      ...outbox,
      enqueue: async (mail) => {
        await outbox.enqueue(mail);
        queued = true;
      },
    },
    sendQueued: async (deps) => (queued ? drainMail(deps) : null),
  };
}

/** Delete settled messages older than a month. Run beside the drain. */
export const purgeMail = ({ outbox, now }: Deps): Promise<number> => outbox.purge(new Date(now().getTime() - KEEP_DAYS * 86_400_000));
