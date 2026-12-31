// File: write.ts
// Path: src/services/ai/kaas/write.ts
//
// CASPA's KaaS personalised mails: a first contact + 5 follow-ups for one SPOC, written by Claude from the client's Tech
// Stack report and Training Programs. Ported from view_spoc_kaas_dashboard.php kaas_generateOne (L6243) and
// kaas_regenOne (L6405, "Regenerate this mail"); the facts are in factPack.ts, the rules in checks.ts.
//
//   writeKaasMails    up to 3 tries, each told what the last one broke; then a repair pass on the mails still breaking a rule
//   rewriteKaasMail   one mail of a saved set again, the others left as they are
//   kaasReadiness     what each client has (the "need their Tech Stack / Training Programs first" pop-up) - no AI
//
// Different from CASPA: the six mails are six required fields of the reply, so its rescue for a missing mail isn't needed.
// A SPOC whose client has neither a Tech Stack nor Training Programs is never written: there is nothing to personalise with.
//
// NOTHING HERE CALLS CLAUDE until the server has KAAS_MAILS_LIVE=1 (user, 31 Dec 2026: "no real mails yet").
// Nothing here saves: the queue worker and the controller do.

import prisma from "@/utils/prisma/client";
import logger from "@/utils/logger";
import { askClaude, mailClient, parseReply, PersonalMailError, PTPL_DEFAULT_MODEL, PTPL_MODELS, type Cost, type Reply } from "@/services/ai/mailClaude";
import type { PersonalMailResult } from "@/services/ai/personalMail.service";
import { EMAIL_SCHEMA, KAAS, KAAS_SYSTEM } from "./config";
import { isSoft, nameTidied, normalize, scrub, toHtml, toReview, validate, validateOne, type Email } from "./checks";
import { OWN_RULES } from "./ownRules";
import { factPack, techFiles, techState, trainingRows, type FactPack } from "./factPack";

export const STAGES = ["FRESH", "FU1", "FU2", "FU3", "FU4", "FU5"] as const;
export type StageKey = (typeof STAGES)[number];
type Stage = { stage: StageKey; subject: string; body: string };
type Schema = Record<string, unknown>;
/** one question to Claude; tests put a made-up one here */
export type AskFn = (userText: string, schema: Schema, maxTokens: number) => Promise<Reply>;

export const kaasMailsOn = () => process.env.KAAS_MAILS_LIVE === "1";
export const KAAS_OFF = "KaaS mails are ready but not switched on yet";

const KEYS = ["first_contact", "follow_up_1", "follow_up_2", "follow_up_3", "follow_up_4", "follow_up_5"] as const;
const object = (properties: Schema): Schema => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
// the mail's shape once, pointed to six times: written out six times, Claude refuses it ("compiled grammar is too large")
const SIX = {
  ...object({ subject: { type: "string" }, ...Object.fromEntries(KEYS.map((k) => [k, { $ref: "#/$defs/email" }])) }),
  $defs: { email: EMAIL_SCHEMA },
};
const ONE = object({ subject: { type: "string" }, emails: { type: "array", items: EMAIL_SCHEMA } });

const asker = (opts: { apiKey: string; model?: string; ask?: AskFn }): AskFn => {
  if (opts.ask) return opts.ask;
  if (!kaasMailsOn()) throw new PersonalMailError(KAAS_OFF);
  const model = opts.model ?? PTPL_DEFAULT_MODEL;
  if (!PTPL_MODELS[model]) throw new PersonalMailError("Unknown model", "bad_model");
  const apiKey = opts.apiKey.trim();
  if (!apiKey) throw new PersonalMailError("Add your own Claude key first - templates are written with each user's own key.", "no_key");
  const client = mailClient(apiKey);
  return (userText, schema, maxTokens) => askClaude(client, { model, system: KAAS_SYSTEM + OWN_RULES, schema, userText, maxTokens, noThinking: true });
};
/** worth another try? A refused key, a rejected request or no connection is not */
const fatal = (e: unknown) => !(e instanceof PersonalMailError) || e.code !== "api" || [0, 400, 401, 403].includes(e.status ?? -1);

const list = (xs: string[]) => `\n- ${xs.join("\n- ")}`;
const packText = (fp: FactPack) => `FACT PACK (the only source of truth):\n${fp.json}`;

// ── one mail again (kaas_regenOne)
const plain = (html: string) =>
  html
    .replace(/<\/(p|tr|li|h[1-6]|div)>/gi, "\n")
    .replace(/<\/t[dh]>/gi, " | ")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .trim();
const rewriteOne = async (fp: FactPack, ask: AskFn, k: number, stages: Stage[], problems: string[], cost: Cost) => {
  const show = (s: Stage) => `Subject: ${s.subject.slice(0, 300)}\n${plain(s.body).slice(0, 4000)}`;
  const at = (s: Stage) => STAGES.indexOf(s.stage);
  const current = stages.find((s) => at(s) === k);
  const others = stages.filter((s) => at(s) !== k).map((s) => `\n--- ${KAAS.headings[at(s)] ?? "Email"} ---\n${show(s)}\n`);
  const base =
    `${packText(fp)}\n\nTASK: rewrite ONLY email ${k + 1} of the six (${KAAS.headings[k]}). Follow every rule for that email: its ` +
    "place and angle in the sequence, the format (paragraphs + the table), 160-200 words, simple English, no greeting or sign-off. " +
    "Write a clearly better, different version than the current one. Do not repeat the subject, table rows, sentences or " +
    'closing question of the other emails.\nReturn the JSON object with "emails" holding exactly ONE email (this one) and ' +
    '"subject" equal to its subject.' +
    (problems.length ? `\n\nTHE CURRENT VERSION HAS THESE PROBLEMS - the new version must not have them:${list(problems.slice(0, 8))}` : "") +
    (current ? `\n\nCURRENT VERSION OF THIS EMAIL (replace it):\n${show(current)}` : "") +
    (others.length ? `\n\nTHE OTHER EMAILS OF THIS SEQUENCE (context only - do not repeat them):${others.join("")}` : "");
  let errs: string[] = [];
  let prev = "";
  let best: { email: Email; errs: string[] } | null = null;
  for (let t = 0; t < 3; t++) {
    const msg =
      base +
      (errs.length ? `\n\nYour previous attempt had these problems - fix them:${list(errs.slice(0, 10))}` : "") +
      (prev ? `\n\nYOUR PREVIOUS ATTEMPT (keep what is fine):\n${prev}` : "");
    prev = "";
    let r: Reply;
    try {
      r = await ask(msg, ONE, 16_000);
    } catch (e) {
      if (fatal(e)) throw e;
      errs = [(e as Error).message];
      continue;
    }
    cost.usd += r.usd;
    if (r.stop === "max_tokens") {
      errs = ["The reply was cut off - return only this one email"];
      continue;
    }
    const got = (parseReply(r.text) as { emails?: unknown[] } | null)?.emails;
    if (r.stop === "refusal" || !Array.isArray(got) || !got.length) {
      errs = [r.stop === "refusal" ? "The model declined the request" : 'Return exactly one email in "emails"'];
      continue;
    }
    const email = nameTidied(normalize(got[0]), fp);
    errs = validateOne(email, k, fp);
    if (!errs.length || (isSoft(errs) && (!best || errs.length <= best.errs.length))) best = { email, errs };
    if (!errs.length) break;
    prev = r.text;
  }
  if (!best) throw new PersonalMailError(`the new mail did not pass the checks: ${errs.slice(0, 3).join("; ")}`);
  return {
    stage: { stage: STAGES[k]!, subject: best.email.subject, body: toHtml(best.email.blocks) } satisfies Stage,
    flags: toReview(best.errs).map((m) => `Check: ${m}`),
  };
};

// ── the six mails (kaas_generateOne)
const toStages = (emails: Email[]): Stage[] => emails.map((e, i) => ({ stage: STAGES[i]!, subject: e.subject, body: toHtml(e.blocks) }));

const writeSix = async (fp: FactPack, ask: AskFn, cost: Cost) => {
  type Draft = { emails: Email[]; errs: string[] };
  let errs: string[] = [];
  let prev = "";
  let model = "";
  let attempts = 0;
  let room = 16_000;
  let soft: Draft | null = null; // only small slips left: usable
  let any: Draft | null = null; // the fewest problems of any kind: can be repaired
  while (attempts < 3) {
    const msg =
      packText(fp) +
      (errs.length ? `\n\nYour previous attempt failed. Fix these problems and return all six emails again:${list(errs.slice(0, 12))}` : "") +
      (prev ? `\n\nYOUR PREVIOUS ATTEMPT (keep what is fine, change only what the problems above need):\n${prev}` : "");
    prev = "";
    attempts++;
    let r: Reply;
    try {
      r = await ask(msg, SIX, room);
    } catch (e) {
      if (fatal(e)) throw e;
      errs = [(e as Error).message];
      continue;
    }
    cost.usd += r.usd;
    model = r.model;
    if (r.stop === "max_tokens") {
      room = 32_000;
      errs = ["The reply was cut off; write shorter emails, at most 2 highlights per paragraph, and never repeat an item"];
      continue;
    }
    const data = parseReply(r.text) as Record<string, unknown> | null;
    if (r.stop === "refusal" || !data) {
      errs = [r.stop === "refusal" ? "The model declined the request" : "The reply was not valid JSON"];
      continue;
    }
    const emails = KEYS.filter((k) => data[k]).map((k) => nameTidied(normalize(data[k]), fp));
    errs = validate(emails, fp);
    const draft = { emails, errs };
    if (!errs.length) return { stages: toStages(emails), flags: [], model, attempts };
    if (emails.length === 6 && (!any || errs.length < any.errs.length)) any = draft;
    if (isSoft(errs) && (!soft || errs.length <= soft.errs.length)) soft = draft;
    prev = r.text;
  }

  // the repair pass: first drop the sentences that break a hard rule, then rewrite only the mails still at fault
  const from = soft ?? any;
  if (from && (!soft || toReview(soft.errs).length)) {
    const emails = scrub(from.emails, fp);
    const left = validate(emails, fp);
    const faults = new Map<number, string[]>();
    let whole = false; // something wrong with the set, not with one mail
    for (const m of left) {
      const n = /^Email ([1-6]):/.exec(m);
      if (isSoft([m]) && !toReview([m]).length) continue;
      if (n) faults.set(Number(n[1]) - 1, [...(faults.get(Number(n[1]) - 1) ?? []), m]);
      else if (!isSoft([m])) whole = true;
    }
    if (!whole && faults.size <= 5) {
      const stages = toStages(emails);
      const flags: string[] = [];
      let fixed = true;
      for (const [k, probs] of faults) {
        try {
          const one = await rewriteOne(fp, ask, k, stages, probs, cost);
          stages[k] = one.stage;
          flags.push(...one.flags);
        } catch (e) {
          if (e instanceof PersonalMailError && e.code === "key_refused") throw e;
          if (!isSoft(probs)) {
            fixed = false; // a hard rule still broken: cannot be used
            break;
          }
          flags.push(...toReview(probs).slice(0, 1).map((m) => `Check: ${m}`));
        }
      }
      if (fixed) return { stages, flags, model, attempts };
    }
  }
  if (soft) return { stages: toStages(soft.emails), flags: toReview(soft.errs).map((m) => `Check: ${m}`), model, attempts };
  throw new PersonalMailError(`the emails did not pass the checks: ${errs.slice(0, 3).join("; ")}`);
};

// ── one SPOC
type Loaded = { skip: string } | { fp: FactPack; hasTech: boolean; hasTraining: boolean };
export const loadKaas = async (tenantId: string, spocId: string): Promise<Loaded> => {
  const s = await prisma.clientSpoc.findFirst({
    where: { id: spocId, tenantId },
    select: {
      firstName: true, lastName: true, designation: true, department: true, clientId: true,
      serviceLine: { select: { code: true, name: true } },
      client: { select: { name: true, company: { select: { industry: { select: { label: true } } } }, csr: { select: { trainingPrograms: true } } } },
    },
  });
  if (!s) return { skip: "SPOC not found or not in your scope" };
  if (s.serviceLine.code?.toUpperCase() !== "KAAS") return { skip: `Not a KaaS SPOC (${s.serviceLine.name}) - these mails are for KaaS only` };
  const name = `${s.firstName} ${s.lastName ?? ""}`.trim();
  if (!name) return { skip: "No SPOC name" };
  const tech = await techState((await techFiles([s.clientId])).get(s.clientId));
  const rows = trainingRows(s.client.csr?.trainingPrograms);
  const fp = factPack(
    {
      name,
      designation: s.designation?.trim() ?? "",
      department: s.department?.trim() ?? "",
      client: { id: s.clientId, name: s.client.name, industry: s.client.company?.industry?.label ?? "" },
    },
    tech,
    rows,
  );
  return { fp, hasTech: !!tech.tech, hasTraining: rows.length > 0 };
};

type Opts = { tenantId: string; spocId: string; apiKey: string; model?: string; ask?: AskFn };

/** Throws PersonalMailError for a refused key / unknown model / switched off; every other way it can't write comes back
 *  as { ok: false, skipped: true, why } with what it cost. */
export const writeKaasMails = async (opts: Opts & { allowMissing?: boolean }): Promise<PersonalMailResult> => {
  const ask = asker(opts);
  const skip = (why: string, usd = 0): PersonalMailResult => ({ ok: false, skipped: true, why: why.slice(0, 400), costUsd: Math.round(usd * 1e4) / 1e4 });
  const l = await loadKaas(opts.tenantId, opts.spocId);
  if ("skip" in l) return skip(l.skip);
  if (!l.hasTech && !l.hasTraining) return skip(`${l.fp.notes.join(", ")} - nothing to write from for this client`);
  if (l.fp.notes.length && !opts.allowMissing) return skip(`${l.fp.notes.join(", ")} - add it to the client first`);
  const cost: Cost = { usd: 0 };
  try {
    const r = await writeSix(l.fp, ask, cost);
    return { ok: true, stages: r.stages, angle: null, flags: [...l.fp.notes, ...r.flags], model: r.model, costUsd: Math.round(cost.usd * 1e4) / 1e4, attempts: r.attempts };
  } catch (e) {
    if (!(e instanceof PersonalMailError) || e.code !== "api") throw e;
    logger.warn(`kaasMails SPOC ${opts.spocId}: ${e.message}`);
    return skip(`The emails could not be written - ${e.message}`, cost.usd);
  }
};

/** "Regenerate this mail": one stage of a saved set. Throws PersonalMailError when it can't. */
export const rewriteKaasMail = async (opts: Opts & { stage: StageKey; stages: Stage[] }) => {
  const ask = asker(opts);
  const l = await loadKaas(opts.tenantId, opts.spocId);
  if ("skip" in l) throw new PersonalMailError(l.skip);
  if (!l.hasTech && !l.hasTraining) throw new PersonalMailError(`${l.fp.notes.join(", ")} - nothing to write from for this client`);
  const cost: Cost = { usd: 0 };
  const r = await rewriteOne(l.fp, ask, STAGES.indexOf(opts.stage), opts.stages, [], cost);
  return { ...r, costUsd: Math.round(cost.usd * 1e4) / 1e4 };
};

/** client → its Tech Stack (ok | missing | unreadable: why) and how many Training Programs it has */
export const kaasReadiness = async (clientIds: string[]): Promise<Map<string, { tech: string; training: number }>> => {
  const [files, csr] = await Promise.all([
    techFiles(clientIds),
    prisma.clientCsr.findMany({ where: { clientId: { in: clientIds } }, select: { clientId: true, trainingPrograms: true } }),
  ]);
  const training = new Map(csr.map((c) => [c.clientId, trainingRows(c.trainingPrograms).length]));
  const out = new Map(clientIds.map((id) => [id, { tech: "missing", training: training.get(id) ?? 0 }]));
  const todo = [...files];
  // 6 at a time: each is a file to fetch and read
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      for (let f = todo.pop(); f; f = todo.pop()) out.get(f[0])!.tech = (await techState(f[1])).state;
    }),
  );
  return out;
};
