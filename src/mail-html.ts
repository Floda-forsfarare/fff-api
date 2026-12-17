/**
 * The HTML version of a mail, in the site's colours: cream paper, blue ink, Falu red for what to
 * pay. Tables and inline styles only, which mail programs render closely alike. Classic Outlook for
 * Windows ignores max-width, so the card is full width there. Every piece of text from a payload is
 * escaped: a member's name is part of the lines.
 *
 * The club's logo travels inside the mail as an inline image (cid:logo), so it shows without the
 * reader allowing remote images, and before the site is on its own domain.
 */
import { MAIL_LOGO_PNG_BASE64 } from "./mail-logo.ts";
import type { InlineImage } from "./ports.ts";

export const LOGO: InlineImage = { contentId: "logo", filename: "floda-forsfarare.png", contentType: "image/png", base64: MAIL_LOGO_PNG_BASE64 };

const PAPER = "#f5ebda";
const CARD = "#fcf8f0";
const RULE = "#ede1cc";
const INK = "#1f3347";
const INK_SOFT = "#4d5f70";
const BLUE = "#2b5c8f";
const FALU = "#9e3b2b";
const SERIF = "Georgia, 'Palatino Linotype', Palatino, 'Book Antiqua', serif";

const CLUB_ADDRESS = "Lissforsvägen 16, 786 95 Dala-Floda";
const CLUB_MAIL = "info@flodaforsfarare.se";

const ENTITIES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);

type Line = { readonly label: string; readonly amountKr: number };

/** A how-to section: paragraphs, numbered steps, then paragraphs. */
export type Guide = { readonly heading: string; readonly before: readonly string[]; readonly steps: readonly string[]; readonly after: readonly string[] };

export type HtmlMail = {
  readonly title: string;
  readonly heading: string;
  readonly intro: string;
  readonly lines: readonly Line[];
  readonly totalKr: number;
  /** What to pay with, for a signup paid by hand; absent on a receipt. */
  readonly payment?: { readonly swish: string; readonly bankgiro: string; readonly reference: string; readonly when: string };
  /** How to get in, after the payment. */
  readonly guide?: Guide;
  readonly closing: string;
};

const kr = (amount: number): string => `${amount}&nbsp;kr`;

function linesTable(lines: readonly Line[], totalKr: number): string {
  const cell = `padding:7px 0;border-bottom:1px solid ${RULE};`;
  const rows = lines
    .map((line) => `<tr><td style="${cell}">${escapeHtml(line.label)}</td><td align="right" style="${cell}padding-left:16px;white-space:nowrap;">${kr(line.amountKr)}</td></tr>`)
    .join("");
  const sum = `<tr><td style="padding:12px 0 0;font-weight:bold;">Summa</td><td align="right" style="padding:12px 0 0 16px;font-weight:bold;white-space:nowrap;">${kr(totalKr)}</td></tr>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:15px;line-height:1.45;color:${INK};">${rows}${sum}</table>`;
}

function paymentBox(payment: NonNullable<HtmlMail["payment"]>): string {
  const row = (label: string, value: string, big = false): string =>
    `<tr><td style="padding:3px 16px 3px 0;color:${INK_SOFT};white-space:nowrap;">${label}</td><td style="padding:3px 0;font-weight:bold;${big ? "font-size:18px;letter-spacing:0.04em;" : ""}">${escapeHtml(value)}</td></tr>`;
  return (
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:26px 0 6px;background:${PAPER};border-left:4px solid ${FALU};">` +
    `<tr><td style="padding:16px 18px;font-size:15px;line-height:1.5;color:${INK};">` +
    `<p style="margin:0 0 8px;font-weight:bold;color:${FALU};">Så betalar du</p>` +
    `<table role="presentation" cellpadding="0" cellspacing="0" style="font-size:15px;color:${INK};">${row("Swish", payment.swish)}${row("Bankgiro", payment.bankgiro)}${row("Referens", payment.reference, true)}</table>` +
    `<p style="margin:10px 0 0;">${escapeHtml(payment.when)}</p>` +
    `</td></tr></table>`
  );
}

function guideSection(guide: Guide): string {
  // A web address in the guide's text is a link in the HTML; the text mail shows it as it is.
  const linked = (text: string): string => escapeHtml(text).replace(/https:\/\/[^\s<]+/g, (url) => `<a href="${url}" style="color:${BLUE};">${url}</a>`);
  const para = (text: string): string => `<p style="margin:0 0 10px;font-size:15px;line-height:1.55;">${linked(text)}</p>`;
  return (
    `<h2 style="margin:28px 0 10px;font-weight:normal;font-size:20px;line-height:1.25;color:${BLUE};">${escapeHtml(guide.heading)}</h2>` +
    guide.before.map(para).join("") +
    `<ol style="margin:0 0 12px;padding-left:22px;font-size:15px;line-height:1.55;">${guide.steps.map((step) => `<li style="margin:0 0 6px;">${escapeHtml(step)}</li>`).join("")}</ol>` +
    guide.after.map(para).join("")
  );
}

/** The whole mail as HTML. Deterministic: the same input gives the same bytes, so a retry is the same request. */
export function renderHtml(mail: HtmlMail): string {
  return (
    `<!doctype html><html lang="sv"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="color-scheme" content="light only"><title>${escapeHtml(mail.title)}</title></head>` +
    `<body style="margin:0;padding:0;background:${PAPER};">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${PAPER};"><tr><td align="center" style="padding:28px 12px;">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:${CARD};border-radius:6px;font-family:${SERIF};color:${INK};">` +
    `<tr><td style="padding:28px 28px 4px;"><table role="presentation" cellpadding="0" cellspacing="0"><tr>` +
    `<td style="vertical-align:middle;"><img src="cid:${LOGO.contentId}" width="64" height="64" alt="" style="display:block;border:0;"></td>` +
    `<td style="vertical-align:middle;padding-left:14px;font-size:20px;color:${BLUE};">Floda Forsfarare</td>` +
    `</tr></table></td></tr>` +
    `<tr><td style="padding:20px 28px 28px;">` +
    `<h1 style="margin:0 0 10px;font-weight:normal;font-size:26px;line-height:1.2;color:${BLUE};">${escapeHtml(mail.heading)}</h1>` +
    `<p style="margin:0 0 22px;font-size:16px;line-height:1.55;">${escapeHtml(mail.intro)}</p>` +
    linesTable(mail.lines, mail.totalKr) +
    (mail.payment ? paymentBox(mail.payment) : "") +
    (mail.guide ? guideSection(mail.guide) : "") +
    `<p style="margin:22px 0 0;font-size:15px;line-height:1.55;">${escapeHtml(mail.closing)}</p>` +
    `</td></tr>` +
    `<tr><td style="padding:16px 28px 24px;border-top:1px solid ${RULE};font-size:13px;line-height:1.5;color:${INK_SOFT};">` +
    `Floda Forsfarare &middot; ${escapeHtml(CLUB_ADDRESS)} &middot; <a href="mailto:${CLUB_MAIL}" style="color:${BLUE};">${CLUB_MAIL}</a>` +
    `</td></tr>` +
    `</table></td></tr></table></body></html>`
  );
}
