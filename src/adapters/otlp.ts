/**
 * Logs to an OpenTelemetry endpoint (Grafana Cloud's OTLP gateway), as OTLP/HTTP JSON over fetch.
 *
 * Every record is written to stdout first, so nothing is lost when the endpoint is down: shipping
 * is batched, best effort, and never awaited by the code that logs.
 */
import { line, record, toStdout } from "../log.ts";
import type { LogRecord } from "../log.ts";
import type { LogLevel, Logger } from "../ports.ts";

export type OtlpConfig = {
  /** The gateway's base URL, for example https://otlp-gateway-prod-eu-north-0.grafana.net/otlp */
  readonly endpoint: string;
  readonly instanceId: string;
  readonly token: string;
  readonly service: string;
  readonly environment: string;
  readonly fetch?: typeof fetch;
  readonly write?: (text: string) => void;
  readonly flushMs?: number;
};

const MAX_BATCH = 100;
const SEVERITY: Record<LogLevel, number> = { info: 9, warn: 13, error: 17 };

type Attribute = { readonly key: string; readonly value: Record<string, string | number | boolean> };

const attribute = (key: string, value: string | number | boolean): Attribute => ({
  key,
  // OTLP JSON carries 64-bit integers as strings.
  value: typeof value === "string" ? { stringValue: value } : typeof value === "boolean" ? { boolValue: value } : Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value },
});

const logRecord = (r: LogRecord): unknown => ({
  timeUnixNano: `${r.at.getTime()}000000`,
  severityNumber: SEVERITY[r.level],
  severityText: r.level.toUpperCase(),
  body: { stringValue: r.event },
  attributes: Object.entries(r.fields).flatMap(([key, value]) => (value === null ? [] : [attribute(key, value)])),
});

export function otlpLogger(config: OtlpConfig): { readonly log: Logger; flush(): Promise<void> } {
  const url = new URL(`${config.endpoint.replace(/\/$/, "")}/v1/logs`);
  // The token travels in a header: never over anything but TLS.
  if (url.protocol !== "https:") throw new Error("The OTLP endpoint must be https");
  const send = config.fetch ?? fetch;
  const write = config.write ?? toStdout;
  const headers = { "Content-Type": "application/json", Authorization: `Basic ${Buffer.from(`${config.instanceId}:${config.token}`).toString("base64")}` };
  const resource = { attributes: [attribute("service.name", config.service), attribute("deployment.environment", config.environment)] };

  const buffer: LogRecord[] = [];
  let timer: NodeJS.Timeout | null = null;

  async function flush(): Promise<void> {
    if (timer) clearTimeout(timer);
    timer = null;
    const batch = buffer.splice(0);
    if (batch.length === 0) return;
    try {
      const body = JSON.stringify({ resourceLogs: [{ resource, scopeLogs: [{ scope: { name: config.service }, logRecords: batch.map(logRecord) }] }] });
      const response = await send(url, { method: "POST", headers, body, signal: AbortSignal.timeout(5000) });
      // The gateway says why in the body (wrong instance, missing scope); `record` scrubs and truncates it.
      if (!response.ok) throw new Error(`OTLP answered ${response.status}: ${(await response.text()).trim()}`);
    } catch (error) {
      // The batch is already on stdout. Say that it did not ship, there only: logging this through
      // `log` would queue another batch to fail.
      write(line(record("warn", "log.ship_failed", { count: batch.length, error: error instanceof Error ? error.message : String(error) })));
    }
  }

  return {
    flush,
    log(level, event, fields) {
      const r = record(level, event, fields);
      write(line(r));
      buffer.push(r);
      if (buffer.length >= MAX_BATCH) void flush();
      else if (!timer) {
        timer = setTimeout(() => void flush(), config.flushMs ?? 2000);
        // unref: a pending flush must not keep a Node process alive. A Worker's timer has no unref, and needs none.
        timer.unref?.();
      }
    },
  };
}
