// File: checks.ts
// Path: src/services/ai/kaas/checks.ts
//
// What happens to Claude's KaaS mails before anyone sees them. Ported from CASPA view_spoc_kaas_dashboard.php:
//   normalize   small slips cleaned up, wording never rewritten           kaas_normalize (L5702)
//   validate    every rule a mail can break, as a list for Claude to fix  kaas_validate (L5896)
//   isSoft      the leftovers still make usable mails                     kaas_errsSoft (L5857)
//   toReview    the leftovers a person should look at                     kaas_errsReview (L5879)
//   scrub       sentences / rows breaking a hard rule removed             kaas_scrubHard (L6126)
//   toHtml      paragraphs + table as mail HTML                           kaas_html (L6075)

import { KAAS } from "./config";
import type { FactPack } from "./factPack";
import { fittingCerts, overclaimed, tidyName, TOO_TECHNICAL } from "./ownRules";
import { reEsc, words } from "./text";

export type Block = { type: "para"; text: string; highlights: string[] } | { type: "table"; headers: string[]; rows: string[][] };
export type Email = { subject: string; blocks: Block[] };

const S = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");
const L = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** certifications we prepare for: the awarding bodies and their best-known exams */
const CERT =
  /\b(aws|amazon|azure|microsoft|oracle|comptia|security\+|cysa\+|linux\+|cloud\+|pmi|pmp|capm|acp|rmp|pba|itil|prince2|peoplecert|msp|p3o|power bi data analyst|managing successful programmes)/i;
/** learning areas a subject may name instead of an exact product */
const AREA =
  /\b(ai|gen ?ai|generative ai|machine learning|cloud|data|analytics|power bi|sql|python|excel|security|cyber ?security|cyber|sap|erp|oracle|azure|aws|microsoft|devops|agile|project management|pmp|prince2|itil|leadership|certifications?|project|planning|scheduling|logistics|supply chain|transport(ation)?|fleet|safety|risk|operations|reporting|dashboards?|compliance|quality|business analysis|capm|msp)\b/i;
/** AI / marketing phrasing that must not reach a recipient; "our research into" is allowed in email 1's opening only */
const AI_PHRASES = [
  "rapidly evolving", "digital landscape", "hope this (e-?mail|message) finds you", "reaching out to explore",
  "unlock(ing)? (your|the) (team|workforce|people)", "empower(ing)? your (workforce|team|people)", "transformational excellence",
  "tailored solutions?", "unique needs", "seamless learning", "cutting[- ]edge", "no obligation", "synerg(y|ies)",
  "following up on my (previous|last|earlier) (e-?mail|message|note)", "annual report describes", "according to (your|the) (company|website|site)",
  "\\b(based on |as part of |through )?our (research|analysis|assessment) (into|of)\\b", "technology stack (indicates|shows|suggests)",
  "your (tech|technology) stack", "\\bcrm\\b", "ai[- ]generated",
].map((p) => new RegExp(p, "i"));
const HARD_WORDS =
  /\b(leverag(e|es|ed|ing)|utili[sz](e|es|ed|ing|ation)|facilitat(e|es|ed|ing)|optimi[sz](e|es|ed|ing|ation)|commenc(e|es|ed|ing)|paradigm|synerg\w*|operationali[sz]\w*|spearhead\w*|endeavou?r\w*|heretofore|aforementioned|henceforth|notwithstanding|actionable|bandwidth|ecosystem|value[- ]add\w*|best[- ]in[- ]class|world[- ]class|game[- ]chang\w*|deep[- ]dive)\b/gi;
const BANNED = KAAS.banned.map((p) => ({ p, re: new RegExp(p, "im") }));
const CONTACT = /[\w.+-]+@[\w-]+\.[\w.]+|\+?\d[\d\s-]{8,}\d/;
const FIRST_APPROACH = /not worked with|no history with|first approach/i;
const HEADERS = ["Technology / Learning Area", "Training We Offer", "Certification Preparation"];
const MIN = 160;
const MAX = 200;
const nameRe = (nm: string) => new RegExp(`(?<![a-z0-9])${reEsc(nm)}(?![a-z0-9])`, "i");

// ── clean up
const para = (b: Record<string, unknown>): Block | null => {
  const text = S(b.text)
    .replace(/\s*\[(?:your name|sender name|name)\]\s*/gi, " ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  if (!text) return null;
  const highlights: string[] = [];
  for (const h of L(b.highlights).map(S)) {
    const at = h ? text.toLowerCase().indexOf(h.toLowerCase()) : -1;
    if (at < 0 || highlights.length >= 2) continue;
    const real = text.slice(at, at + h.length); // the paragraph's own spelling
    if (!highlights.includes(real)) highlights.push(real);
  }
  return { type: "para", text, highlights };
};
const table = (b: Record<string, unknown>): Block | null => {
  let headers = L(b.headers).map(S).filter(Boolean);
  let rows = L(b.rows)
    .map((r) => L(r).map(S))
    .filter((r) => r.some((x) => x !== "" && x !== "-"))
    .map((r) => headers.map((_, i) => r[i] || "-"));
  if (!headers.length || !rows.length) return null;
  if (headers.length === 3) headers = [...HEADERS];
  // the certification column names only certifications we prepare for, that fit their row: anything else is left empty; no row has one = no column
  const c = headers.findIndex((h) => /certif/i.test(h));
  if (c >= 0) {
    rows = rows.map((r) => r.map((x, i) => (i !== c ? x : CERT.test(x) ? fittingCerts(x, r.filter((_, n) => n !== c).join(" ")) : "")));
    if (headers.length > 2 && rows.every((r) => !r[c])) {
      headers = headers.filter((_, i) => i !== c);
      rows = rows.map((r) => r.filter((_, i) => i !== c));
    }
  }
  return { type: "table", headers, rows };
};
/** one mail from the reply: empty blocks, a greeting, a sign-off and name placeholders dropped */
export const normalize = (raw: unknown): Email => {
  const e = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const blocks = L(e.blocks).flatMap((x) => {
    const b = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
    return (b.type === "para" ? para(b) : b.type === "table" ? table(b) : null) ?? [];
  });
  const first = blocks.find((b) => b.type === "para");
  if (first?.type === "para" && /^\s*(dear|hi|hello|hey)\b/i.test(first.text)) {
    const rest = /^\s*(?:dear|hi|hello|hey)\b[^,.!\n]{0,40}[,.!\n]\s*(.+)$/is.exec(first.text)?.[1]?.trim();
    if (words(first.text) <= 6) blocks.splice(blocks.indexOf(first), 1);
    else if (rest) first.text = rest[0]!.toUpperCase() + rest.slice(1);
  }
  let last = blocks[blocks.length - 1];
  if (last?.type === "para" && /^\s*((best|kind|warm)\s+)?(regards|sincerely|thanks|thank you|cheers|many thanks)\b/i.test(last.text) && words(last.text) <= 15) {
    blocks.pop();
    last = blocks[blocks.length - 1];
  }
  if (last?.type === "para") {
    const t = last.text
      .replace(/(?<=[.!?])\s+((many\s+)?thanks|thank you)\b[^.!?]{0,80}[.!]?\s*$/i, "")
      .replace(/(?<=[.!?])\s+((best|kind|warm)\s+)?regards\b.*$/is, "")
      .trim();
    if (t) last.text = t;
  }
  return { subject: S(e.subject), blocks };
};

/** the client's name as a person would write it, everywhere */
export const nameTidied = (e: Email, fp: FactPack): Email => {
  const t = (s: string) => tidyName(s, fp.client);
  return {
    subject: t(e.subject),
    blocks: e.blocks.map((b) => (b.type === "para" ? { ...b, text: t(b.text), highlights: b.highlights.map(t) } : { ...b, rows: b.rows.map((r) => r.map(t)) })),
  };
};

// ── the rules
/** the texts that say what the client has: subject, paragraphs, first column (the other columns are what WE offer) */
const aboutClient = (e: Email) => [e.subject, ...e.blocks.flatMap((b) => (b.type === "para" ? [b.text] : b.rows.map((r) => r[0] ?? "")))].join("\n");
const anchorsOf = (fp: FactPack): string[] => {
  const generic = new Set(
    "cloud service services platform software fundamentals associate professional certified certification administration administrator solutions technology technologies training skills skill system systems application applications bank".split(" "),
  );
  const parts = fp.anchors.flatMap((a) => a.split(/[^\p{L}\p{N}]+/u)).filter((p) => p.length >= 3 && !generic.has(p.toLowerCase()));
  return [...new Set([...fp.anchors.map((a) => a.trim()), ...parts])].filter(Boolean);
};
/** the problems of ONE mail at its place in the sequence (0 = first contact, 1-5 = follow-ups) */
export const validateOne = (e: Email, i: number, fp: FactPack): string[] => {
  const errs: string[] = [];
  const bad = (m: string) => errs.push(`Email ${i + 1}: ${m}`);
  const { subject } = e;
  const n = words(subject);
  if (!subject) bad("missing subject");
  else {
    if (n < 4 || n > 10) bad("subject must contain 4-10 words");
    if (!AREA.test(subject) && !anchorsOf(fp).some((a) => new RegExp(`(?<![\\p{L}\\p{N}])${reEsc(a)}(?![\\p{L}\\p{N}])`, "iu").test(subject)))
      bad("subject must name a technology or learning area");
  }
  if (/\b(training priorities|what should (?:we|your team) learn next|where should we start|quick question|checking in|touching base|a training plan|training plan for your team|team training options)\b/i.test(subject))
    bad("replace the generic subject wording with a specific, benefit-led hook");
  if (!e.blocks.length) {
    bad("'blocks' must be a non-empty list");
    return errs;
  }
  const texts: string[] = [];
  const tables: Extract<Block, { type: "table" }>[] = [];
  for (const b of e.blocks) {
    if (b.type === "para") texts.push(b.text);
    else tables.push(b);
  }
  if (texts.length < 2 || texts.length > 6) bad("write 3-5 short paragraphs outside the table");
  if (tables.length > 1) bad("use at most one table");
  if (!tables.length) bad(`include the table (${HEADERS.join(" | ")}) - every email uses the same format`);
  const [lo, hi] = i === 0 ? [3, 5] : i === 5 ? [2, 3] : [3, 4];
  for (const t of tables) {
    if (t.headers.length < 2 || t.headers.length > 3) bad(`the table needs the columns ${HEADERS.join(" | ")}`);
    if (t.rows.length < lo || t.rows.length > hi) bad(`the table needs ${lo}-${hi} rows (currently ${t.rows.length})`);
    if (t.rows.some((r) => r.some((c) => words(c) > 15))) bad("keep table cells short (a few words, no sentences)");
  }
  const prose = texts.join("\n");
  const joined = e.blocks.flatMap((b) => (b.type === "para" ? [b.text] : [...b.headers, ...b.rows.flat()])).filter(Boolean).join("\n");
  const [open = ""] = texts;
  const close = texts[texts.length - 1] ?? "";
  if (/^\s*(dear|hi|hello|hey)\b/i.test(open)) bad("do not include a greeting");
  const count = words(prose) + tables.reduce((s, t) => s + t.rows.flat().reduce((a, c) => a + words(c), 0), 0);
  // aim 160-200; a near miss (10 words either side) is accepted: Claude cannot count exactly
  if (count < MIN - 10 || count > MAX + 10)
    bad(
      `the email (paragraphs + table cells) must contain ${MIN}-${MAX} words (currently ${count})` +
        (count > MAX
          ? ` - remove ${count - MAX + 5}+ words: cut repetition and extra detail`
          : MIN - count > 40
            ? " - rewrite it as a full email in the same format as email 1: opening, why it matters, the 3-column table with certifications, how the training runs, the call to action"
            : ` - add ${MIN + 5 - count}+ words: one more useful, specific sentence (no filler)`),
    );
  if ((prose.match(/\?/g) ?? []).length > 1) bad("ask at most one question - end with one soft call to action");
  if (/^\s*(best regards|kind regards|warm regards|regards|sincerely|thanks)\b/i.test(close) && words(close) <= 8) bad("do not include a sign-off or thanks line");
  if (/\[(?:your name|sender name|name)\]/i.test(joined)) bad("do not include a sender-name placeholder");
  for (const { p, re } of BANNED) {
    if (re.test(joined)) bad(`forbidden claim matching /${p}/`);
    if (re.test(subject)) bad(`forbidden subject wording matching /${p}/`);
  }
  for (const nm of fp.forbidden) if (nameRe(nm).test(`${subject}\n${joined}`)) bad(`names third-party vendor/trainer '${nm}' - remove it`);
  const about = aboutClient(e);
  for (const nm of fp.weak) if (nameRe(nm).test(about)) bad(`names '${nm}', which the report calls old or unconfirmed - remove it`);
  const sure = overclaimed(prose, fp.unsure, fp.sure);
  if (sure.length) bad(`says as a fact that the client uses ${sure.slice(0, 3).join(", ")} - not confirmed: write "appears to", "may" or "if your teams"`);
  if (fp.persona === "finance") {
    const tech = [...new Set(about.match(new RegExp(TOO_TECHNICAL.source, "gi"))?.map((x) => x.toLowerCase()) ?? [])];
    if (tech.length) bad(`too technical for a finance reader (${tech.slice(0, 4).join(", ")}) - write about finance, reporting, risk or planning skills instead`);
  }
  if (CONTACT.test(joined)) bad("contains an email address or phone number - remove it");
  if (fp.existing && FIRST_APPROACH.test(joined))
    bad("this client is one of our reference clients - do not call it a first approach or say we have no history with them");
  // whole words only, and not for very short titles ("IT" inside "with")
  if (fp.designation.length >= 5 && new RegExp(`(?<![\\p{L}\\p{N}])${reEsc(fp.designation)}(?![\\p{L}\\p{N}])`, "iu").test(joined))
    bad("use the SPOC's designation to personalize silently; do not state it in the email");
  const aiText = `${i === 0 ? joined.replace(open, () => "") : joined}\n${subject}`;
  const hits = AI_PHRASES.flatMap((re) => re.exec(aiText)?.[0] ?? []).map((h) => `"${h}"`);
  const generic = /^\s*(based on (publicly|public) available information|we understand that|according to online sources|we came across|as per our (online )?research)/i.exec(open);
  if (generic)
    bad(
      `generic opening "${generic[1]}" - ${i === 0 ? 'open with a research-based statement such as "Our research into <client>\'s technology landscape ..."' : "open naturally without it"}`,
    );
  if (hits.length) bad(`AI or marketing phrasing - rewrite naturally without ${hits.slice(0, 4).join(", ")}`);
  const long = prose.split(/(?<=[.!?])\s+|\n/).filter((s) => words(s) > 34).length;
  if (long) bad(`simple English - ${long} sentence(s) over 30 words; split them into short sentences`);
  const plain = i === 0 ? prose.replace(/technology (and learning )?ecosystem/gi, "technology landscape") : prose;
  const hard = [...new Set((plain.match(HARD_WORDS) ?? []).map((w) => w.toLowerCase()))];
  if (hard.length) bad(`simple English - replace hard or buzz words with common ones: ${hard.slice(0, 5).join(", ")}`);
  return errs;
};
/** the whole sequence: every mail, plus what must differ between them */
export const validate = (emails: Email[], fp: FactPack): string[] => {
  if (emails.length !== 6) return [`Expected 6 emails, got ${emails.length || "none"}`];
  const errs: string[] = [];
  const subjects = new Set<string>();
  emails.forEach((e, i) => {
    errs.push(...validateOne(e, i, fp));
    const key = e.subject.replace(/\s+/g, " ").toLowerCase();
    if (key && subjects.has(key)) errs.push(`Email ${i + 1}: subject must be distinct`);
    subjects.add(key);
  });
  const paras = emails.flatMap((e) => e.blocks.flatMap((b) => (b.type === "para" && b.text.length > 60 ? [b.text] : [])));
  if (new Set(paras).size !== paras.length) errs.push("Identical paragraph reused across emails");
  return errs;
};

const LENGTH = /must contain (\d+)-(\d+) words \(currently (\d+)\)/;
const SOFT =
  /subject must contain 4-10 words|subject must name a technology|replace the generic subject|subject must be distinct|short paragraphs outside the table|at most one table|include the table|the table needs|keep table cells short|ask at most one question|do not include a greeting|do not include a sign-off|designation to personalize silently|Identical paragraph|AI or marketing phrasing|simple English|generic opening|says as a fact|too technical for a finance/;
/** the problems left still make usable mails. Not: forbidden claims, vendor names, contact details, a length far off */
export const isSoft = (errs: string[]): boolean =>
  errs.length > 0 &&
  errs.every((m) => {
    const w = LENGTH.exec(m);
    return w ? Number(w[3]) >= 0.6 * Number(w[1]) && Number(w[3]) <= 1.5 * Number(w[2]) : SOFT.test(m);
  });
/** the problems worth a person's look: far off the length, no table, wording a recipient would notice */
export const toReview = (errs: string[]): string[] =>
  errs.filter((m) => {
    const w = LENGTH.exec(m);
    if (w) return Number(w[3]) < Number(w[1]) - 20 || Number(w[3]) > Number(w[2]) + 40;
    if (m.includes("AI or marketing phrasing"))
      return /"[^"]+"/.test(m.replace(/"(?:based on |as part of |through )?our (?:research|analysis|assessment) (?:into|of)"(, )?/gi, ""));
    return /include the table|the table needs the columns|says as a fact|too technical for a finance/.test(m);
  });

/** removes the sentences and table rows that break a hard rule; the wording that is kept is not changed */
export const scrub = (emails: Email[], fp: FactPack): Email[] => {
  const pats = [CONTACT, ...BANNED.filter(({ p }) => !p.startsWith("^")).map((b) => b.re), ...fp.forbidden.map(nameRe), ...(fp.existing ? [FIRST_APPROACH] : [])];
  const weak = fp.weak.map(nameRe);
  const hit = (t: string) => pats.some((re) => re.test(t));
  const doubted = (t: string) => weak.some((re) => re.test(t));
  /** without every sentence a match touches (a name like "W. P. Carey School" runs over several "sentences") */
  const clean = (text: string) => {
    const spans = [...pats, ...weak].flatMap((re) => [...text.matchAll(new RegExp(re.source, `${re.flags}g`))].map((m) => [m.index, m.index + m[0].length] as const));
    let at = 0;
    return text
      .split(/((?<=[.!?])\s+)/)
      .map((s) => ({ s, from: at, to: (at += s.length) }))
      .filter((x, i) => i % 2 === 0 && !spans.some(([a, b]) => a < x.to && b > x.from))
      .map((x) => x.s)
      .join(" ");
  };
  return emails.map((e) => ({
    subject: e.subject,
    blocks: e.blocks.flatMap((b): Block[] => {
      if (b.type === "table") {
        const rows = b.rows.filter((r) => !hit(r.join(" ")) && !doubted(r[0] ?? ""));
        return rows.length ? [{ ...b, rows }] : [];
      }
      if (!hit(b.text) && !doubted(b.text)) return [b];
      const text = clean(b.text);
      return text ? [{ type: "para", text, highlights: b.highlights.filter((h) => text.includes(h)) }] : [];
    }),
  }));
};

// ── the mail
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
const highlighted = (text: string, terms: string[]) => {
  if (!terms.length) return esc(text);
  const longest = [...terms].sort((a, b) => b.length - a.length).map(reEsc).join("|");
  return text
    .split(new RegExp(`(?<![\\p{L}\\p{N}])(${longest})(?![\\p{L}\\p{N}])`, "iu"))
    .map((t, i) => (i % 2 ? `<strong style="color:#1f3864;background:#eaf2ff;padding:1px 3px;border-radius:3px;">${esc(t)}</strong>` : esc(t)))
    .join("");
};
const P = 'style="margin:0 0 15px;font-family:Calibri,Arial,sans-serif;font-size:15px;color:#344054;line-height:1.65"';
const TH = 'style="text-align:left;font-weight:bold;font-size:14px;color:#1d2939;padding:8px 12px 8px 0;border-bottom:1px solid #d0d5dd;vertical-align:bottom"';
const TD = 'style="font-size:14px;color:#344054;padding:9px 12px 9px 0;border-bottom:1px solid #eaecf0;vertical-align:top"';
/** inline styles, so mail clients keep them */
export const toHtml = (blocks: Block[]): string =>
  blocks
    .map((b) =>
      b.type === "para"
        ? `<p ${P}>${highlighted(b.text, b.highlights)}</p>`
        : '<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;max-width:640px;font-family:Calibri,Arial,sans-serif;line-height:1.45;margin:2px 0 18px">' +
          `<tr>${b.headers.map((x) => `<th ${TH}>${esc(x)}</th>`).join("")}</tr>` +
          `${b.rows.map((r) => `<tr>${r.map((x) => `<td ${TD}>${esc(x)}</td>`).join("")}</tr>`).join("")}</table>`,
    )
    .join("");
