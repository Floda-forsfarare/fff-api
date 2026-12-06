/**
 * Personnummer: read it strictly, and seal it before it is stored.
 *
 * The club reports members to the federation (Idrottsarenan), which identifies people by
 * personnummer. That is the only use: it is sealed at signup, opened only when a member is
 * reported, and never logged, emailed or returned by the API.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import type { Sealer } from "./ports.ts";

export type Personnummer = { readonly digits: string; readonly birthYear: number };

/**
 * Twelve digits, YYYYMMDD-NNNN with or without the dash. The ten-digit form is refused because
 * it does not say which century. Samordningsnummer (day plus 60) are accepted.
 */
export function parsePersonnummer(input: string): Personnummer | null {
  const match = /^(\d{4})(\d{2})(\d{2})-?(\d{4})$/.exec(input.trim());
  if (!match) return null;
  const [, yyyy = "", mm = "", dd = "", last = ""] = match;
  const year = Number(yyyy);
  const month = Number(mm);
  const day = Number(dd) > 60 ? Number(dd) - 60 : Number(dd);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1900 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;

  // Luhn over the ten-digit form: every other digit doubled, the digits of the products summed.
  const ten = yyyy.slice(2) + mm + dd + last;
  let sum = 0;
  for (let i = 0; i < ten.length; i++) {
    const n = Number(ten[i]) * (i % 2 === 0 ? 2 : 1);
    sum += n > 9 ? n - 9 : n;
  }
  return sum % 10 === 0 ? { digits: yyyy + mm + dd + last, birthYear: year } : null;
}

const b64 = (bytes: Buffer): string => bytes.toString("base64url");

/**
 * AES-256-GCM with a fresh nonce per value. The context (the person's id) is authenticated but
 * not stored, so a sealed value copied onto another row fails to open instead of leaking.
 * Format: v1.<nonce>.<ciphertext>.<tag>, so the key can be rotated behind a version later.
 */
export function aesGcmSealer(key: Buffer): Sealer {
  if (key.length !== 32) throw new Error("The sealing key must be 32 bytes");
  return {
    seal(plain, context) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(Buffer.from(context));
      const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return `v1.${b64(nonce)}.${b64(body)}.${b64(cipher.getAuthTag())}`;
    },
    open(sealed, context) {
      const [version, nonce, body, tag, ...rest] = sealed.split(".");
      if (version !== "v1" || !nonce || !body || !tag || rest.length > 0) throw new Error("Not a sealed value");
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(nonce, "base64url"), { authTagLength: 16 })
        .setAAD(Buffer.from(context))
        .setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
    },
  };
}
