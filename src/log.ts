/**
 * Log records, and the one place that decides what a log line may contain.
 *
 * Callers log ids, amounts and outcomes, never a person's details. `scrub` is the net under that
 * rule: an error message from Parakey or the federation can quote back what it was sent, so every
 * string is scrubbed on its way into a record, whichever logger it ends up in.
 */
import type { LogFields, LogLevel, Logger } from "./ports.ts";

// Ten or twelve digits with an optional separator. An all-digit stretch of an id that happens to
// have this shape is masked too; losing that is the cheaper mistake.
const PERSONNUMMER = /(?<!\d)\d{6}(?:\d{2})?[-+]?\d{4}(?!\d)/g;
const EMAIL = /[^\s@"'<>,;:()]+@[^\s@"'<>,;:()]+\.[^\s@"'<>,;:()]+/g;
const MAX_TEXT = 500;

// Cut before masking so the regexes never scan an unbounded string (EMAIL is quadratic on a long run); the margin keeps a match that crosses MAX_TEXT whole.
export const scrub = (text: string): string => text.slice(0, MAX_TEXT * 2).replace(PERSONNUMMER, "[personnummer]").replace(EMAIL, "[email]").slice(0, MAX_TEXT);

export type LogRecord = { readonly at: Date; readonly level: LogLevel; readonly event: string; readonly fields: LogFields };

export function record(level: LogLevel, event: string, fields: LogFields = {}, at = new Date()): LogRecord {
  const clean = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, typeof value === "string" ? scrub(value) : value]));
  return { at, level, event: scrub(event), fields: clean };
}

/** One JSON object per line: what a log collector reading stdout expects. */
export const line = (r: LogRecord): string => JSON.stringify({ time: r.at.toISOString(), level: r.level, event: r.event, ...r.fields });

export const toStdout = (text: string): void => void process.stdout.write(`${text}\n`);

export const consoleLogger = (write: (text: string) => void = toStdout): Logger => (level, event, fields) => write(line(record(level, event, fields)));
