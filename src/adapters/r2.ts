/** The photos of the clubhouse's fault reports in Cloudflare R2, through the Worker's bucket binding. */
import type { PhotoStore } from "../ports.ts";

/** The part of an R2 bucket binding this file uses. */
export type R2Like = {
  put(key: string, value: Blob, options: { readonly httpMetadata: { readonly contentType: string } }): Promise<unknown>;
  get(key: string): Promise<{ readonly body: ReadableStream; readonly httpMetadata?: { readonly contentType?: string } } | null>;
};

export function r2Photos(bucket: R2Like): PhotoStore {
  return {
    put: async (key, photo, contentType) => void (await bucket.put(key, photo, { httpMetadata: { contentType } })),
    async get(key) {
      const object = await bucket.get(key);
      return object ? { body: object.body, contentType: object.httpMetadata?.contentType ?? "" } : null;
    },
  };
}
