// File: heavy.ts
// Path: src/utils/prisma/heavy.ts
//
// Heavy counts (the dashboard cards, filter lists, trends — everything behind utils/swrCache) may use
// only some of the pool's connections at a time. The cards alone ask 16 questions at once; without this
// they take all 9 connections and the rows, the menu and every small call wait behind them.
// Don't use prisma.$transaction([...]) inside a heavy count: its queries start together or not at all.

import { AsyncLocalStorage } from "node:async_hooks";

const LIMIT = Number(process.env.HEAVY_QUERIES ?? 4);
const store = new AsyncLocalStorage<true>();
const waiting: (() => void)[] = [];
let running = 0;

/** run fn; every database query it makes is a heavy one */
export const asHeavy = <T>(fn: () => Promise<T>): Promise<T> => store.run(true, fn);

/** called by the Prisma extension around every query: heavy ones take turns, the rest go straight through */
export const inTurn = async <T>(run: () => Promise<T>): Promise<T> => {
  if (!store.getStore()) return run();
  // a finishing query hands its place to the next one, so `running` stays right
  if (running >= LIMIT) await new Promise<void>((go) => waiting.push(go));
  else running++;
  try {
    return await run();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
};
