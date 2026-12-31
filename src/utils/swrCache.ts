// File: swrCache.ts
// Path: src/utils/swrCache.ts
//
// Stale-while-revalidate for heavy, read-only aggregates (dashboard cards over ~300k SPOCs).
// - younger than freshMs  → served from memory, no query
// - older, but under maxMs → served from memory at once, refreshed in the background
// - older than maxMs, or not there → computed, and the caller waits
// One computation per key at a time: concurrent callers share the same promise, so ten
// tabs opening the Everyone view run the 11-second query once, not ten times.

import { asHeavy } from "@/utils/prisma/heavy";

type Entry<T> = { value: T; at: number };

const store = new Map<string, Entry<unknown>>();
const inflight = new Map<string, Promise<unknown>>();
const MAX_KEYS = 500;

function run<T>(key: string, compute: () => Promise<T>, quick: boolean): Promise<T> {
  const running = inflight.get(key) as Promise<T> | undefined;
  if (running) return running;
  const p = (quick ? compute() : asHeavy(compute))
    .then((value) => {
      store.delete(key); // re-insert so Map order is least-recently-written first
      store.set(key, { value, at: Date.now() });
      while (store.size > MAX_KEYS) store.delete(store.keys().next().value as string);
      return value;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

export async function swr<T>(
  key: string,
  compute: () => Promise<T>,
  { freshMs = 120_000, maxMs = 30 * 60_000 } = {},
): Promise<{ value: T; asOf: Date; cached: boolean }> {
  // an entry kept a minute or less is a quick count its screen is waiting for (a list's total):
  // it does not queue with the heavy ones
  const quick = freshMs <= 60_000;
  const hit = store.get(key) as Entry<T> | undefined;
  const age = hit ? Date.now() - hit.at : Infinity;
  if (hit && age < maxMs) {
    if (age >= freshMs) run(key, compute, quick).catch(() => {}); // background refresh; the old value stands if it fails
    return { value: hit.value, asOf: new Date(hit.at), cached: true };
  }
  const value = await run(key, compute, quick);
  return { value, asOf: new Date(), cached: false };
}

/** drop every entry whose key starts with prefix — e.g. after an import, so the cards catch up now */
export function swrForget(prefix: string) {
  for (const k of store.keys()) if (k.startsWith(prefix)) store.delete(k);
}
