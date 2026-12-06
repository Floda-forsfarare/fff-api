/**
 * Idrottsarenan, the federation's member registry (the successor to IdrottOnline).
 *
 * There is nothing to call yet. Riksidrottsförbundet opens its Person API only to suppliers of
 * club systems, after a licence agreement and an approved run in their test environment, and a
 * connected system must then keep their registry complete: every active member added, changed
 * and reported when they leave. Until the club has that access, this adapter answers "try later"
 * for every member, so nothing is lost and the board drains the queue with outbox.exportPending.
 *
 * When access exists, this file is the only one that changes.
 */
import type { FederationRegistry } from "../ports.ts";

export const idrottsarenanPending: FederationRegistry = {
  upsertMember: () => Promise.resolve({ ok: false, retry: true, error: "Idrottsarenan API access has not been granted" }),
};
