// File: personalMail.service.ts
// Path: src/services/ai/personalMail.service.ts
//
// CASPA's personalised campaign emails ("Generate personalised template", Campaign > Create Campaign >
// Personalised), ported from view_spoc_csr_dashboard.php — a faithful port, not a redesign:
//   constants + models + prices          L5650–5680 (B2I_PTPL_MODELS, MIN/MAX_WORDS, STEPS, MONEY_RE, SCHEMA)
//   the system prompt                    L5681–5914 (B2I_PTPL_SYSTEM, copied verbatim)
//   data helpers                         L5917–6312 (ptplS, FyLabel, FyKey, Rupees, Count, Json, Crore, Financials,
//                                                    IsEducation, Prior, Programs, Audience, EmailNote, SpendStatus,
//                                                    Priority, Play, IsCpsu, StripHonorific, Profile, DataJson)
//   guardrails                           L6314–6523 (TableRows/Text/Html, Words, Body, Check*, Evaluate)
//   Claude call, retry, fallback, cost   L6527–6619 (ptplCost, ptplRequest, ptplGenerate)
//   write + regenerate once              L6621–6650 (ptplWrite)
//   one SPOC                             L9812–9960 (b2ispoc_handlePtplGenerate: checks, skip reasons, stage HTML, flags)
//
// For each SPOC: a main mail + 5 follow-ups written by Claude from the client's CSR programmes and figures —
// never invented (guardrails, one regeneration with the fixes). Body = the paragraphs only: no greeting, no
// signature; the initial mail's programme table sits before the closing ask.
//
// The Claude key is the person's own. It is passed to the SDK and nowhere else: never logged, stored or put
// in a message. Nothing here writes to the database — saving the result (CASPA b2ispoc_ptplStoreSave →
// PersonalTemplate) and the user's SPOC scope / CSR-campaign checks are the caller's job.
//
// CASPA columns → sift:
//   s_name / s_designation / s_email / category_1   ClientSpoc first+last name / designation / email / serviceLine
//   clientname / state / district                   Client.name / primary active ClientLocation state, district
//   client_category, csr_category                   ClientCompany.category (Lookup label), ClientCsr.caspaCsrCategory
//   dep_category                                    no sift column — falls back to the category, as CASPA does when blank
//   csr_budget_fy / csr_spent_fy / csr_unspent_fy,
//   tbl_csr_fy_budget                               ClientCsrFinancial (fy, budgetRs, spentRs, unspentRs; + obligationRs)
//   skilling_programs                               ClientCsr.skillingPrograms (CASPA JSON, migrated as-is)
//                                                   + ClientCsrProgram rows (what sift's pipeline reads from reports — CASPA's
//                                                   pipeline wrote those into skilling_programs), in the same entry shape
//   district_spend                                  NO sift equivalent (no district-wise CSR spend is kept) → always []
//   ptplPrior: tbl_spoc_ptpl_store, tbl_campaign_log PersonalTemplate of the client; CampaignRecipient FRESH rows of the client

import Anthropic from "@anthropic-ai/sdk";
import prisma from "@/utils/prisma/client";
import logger from "@/utils/logger";

// ── constants (L5650–5680) ───────────────────────────────────────────────────

/** models the page may pick: label, USD per 1M tokens (input, output, cache read, cache write), fallback model */
export const PTPL_MODELS: Record<
  string,
  { label: string; inPer1M: number; outPer1M: number; cacheReadPer1M: number; cacheWritePer1M: number; fallback: string }
> = {
  "claude-haiku-5-5": {
    label: "Claude Haiku 5.5 - cheapest, fast (default)",
    inPer1M: 0.1,
    outPer1M: 0.5,
    cacheReadPer1M: 0.01,
    cacheWritePer1M: 0.125,
    fallback: "claude-sonnet-5-5",
  },
  "claude-sonnet-5-5": {
    label: "Claude Sonnet 5.5 - better writing, about 20x Haiku",
    inPer1M: 2.0,
    outPer1M: 10.0,
    cacheReadPer1M: 0.2,
    cacheWritePer1M: 2.5,
    fallback: "claude-haiku-5-5",
  },
  "claude-opus-5-5": {
    label: "Claude Opus 5.5 - best quality, most expensive",
    inPer1M: 4.0,
    outPer1M: 20.0,
    cacheReadPer1M: 0.2,
    cacheWritePer1M: 5.0,
    fallback: "claude-sonnet-5-5",
  },
};
/** B2I_PTPL_MODEL — the default on the page (user 3 Nov 2026) */
export const PTPL_DEFAULT_MODEL = "claude-haiku-5-5";
/** B2I_PTPL_FALLBACK — on a failed / refused reply, for a model not in PTPL_MODELS */
const PTPL_FALLBACK = "claude-sonnet-5-5";
const PTPL_MIN_WORDS = 150; // every email body (main + follow-ups)
const PTPL_MAX_WORDS = 200;
const PTPL_STEPS = ["initial", "followup_1", "followup_2", "followup_3", "followup_4", "followup_5"] as const;
type Stage = "FRESH" | "FU1" | "FU2" | "FU3" | "FU4" | "FU5";
const STAGES: Stage[] = ["FRESH", "FU1", "FU2", "FU3", "FU4", "FU5"];
const PTPL_CATEGORY = "CSR";
/** B2I_PTPL_MONEY_RE — a new RegExp each use (the g flag keeps state) */
const moneyRe = () => /(?:\bRs\.?|\bINR|\u20B9)\s*~?\s*(-?\d[\d,]*(?:\.\d+)?)(\s*\+)?/giu;
/** B2I_PTPL_SCHEMA (L5676), as CASPA has it */
const PTPL_SCHEMA_JSON =
  "{\"type\": \"object\", \"properties\": {\"angle\": {\"type\": \"string\"}, \"programme_line\": {\"type\": \"string\"}, \"emails\": {\"type\": \"array\", \"items\": {\"type\": \"object\", \"properties\": {\"step\": {\"type\": \"string\", \"enum\": [\"initial\", \"followup_1\", \"followup_2\", \"followup_3\", \"followup_4\", \"followup_5\"]}, \"subject\": {\"type\": \"string\"}, \"paragraphs\": {\"type\": \"array\", \"items\": {\"type\": \"string\"}}, \"table\": {\"type\": \"array\", \"items\": {\"type\": \"object\", \"properties\": {\"programme\": {\"type\": \"string\"}, \"focus\": {\"type\": \"string\"}, \"how_we_can_help\": {\"type\": \"string\"}}, \"required\": [\"programme\", \"focus\", \"how_we_can_help\"], \"additionalProperties\": false}}}, \"required\": [\"step\", \"subject\", \"paragraphs\", \"table\"], \"additionalProperties\": false}}}, \"required\": [\"angle\", \"programme_line\", \"emails\"], \"additionalProperties\": false}";

// = step8_emails/email_prompt.py SYSTEM_PROMPT as of v3.18 (CASPA B2I_PTPL_SYSTEM, L5681–5914, copied verbatim)
const PTPL_SYSTEM = `You write CSR-partnership outreach email sequences for a skilling and
placement organisation, to CSR decision-makers at Indian companies and
CPSUs. Each sequence is 1 initial email + 5 follow-ups, read and sent by a
person after review.

=== OFFER ===
Sender: an NSDC-aligned skilling and placement organisation. The emails are
written in the voice of the team ("we", "our team", "our programme"); never use
"I", "me" or "my". NEVER write
the sender's company name or brand ("SFJ", "SFJ Business Solutions",
"BSkilling") anywhere in a subject or a body - the signature is added when
the email is sent, so never write a sign-off or signature either.

THE PROGRAMME (fixed facts from the sender's AWS re/Start CSR programme page
- use these and nothing beyond them; rephrase, never change the substance):
- A free (learners pay nothing), full-time, instructor-led 12-week cloud
  programme, delivered in official partnership with Amazon Web Services
  (AWS re/Start).
- Takes youth with no technical background from cloud basics to hands-on
  labs: AWS services, Linux, networking, security, Python, databases and
  AI/ML.
- Prepares learners for the AWS Certified Cloud Practitioner exam (mock
  tests and expert guidance).
- Ends with placement support - resume building, mock interviews and
  introductions to employers - aimed at entry-level cloud and IT roles.
- Inclusive tracks: AI-awareness, youth-training and career-path tracks,
  plus dedicated tracks for women, persons with disabilities and LGBTQ+
  candidates. Each cohort is measured: enrolment, completion, certification
  and placement are counted (by group), not just attendance.
- NSDC-aligned. Works ALONGSIDE the client's existing CSR programmes and
  implementing partners, under the client's standards and reporting -
  complementing, never replacing them. The CSR rupee goes into capability
  (curriculum, instructors, labs, placement effort).
- Can start as one small, measured cohort (pilot); scale only if the
  outcomes hold. Often a fit for a client's unspent / earmarked CSR budget.
- For CPSUs: CSR-1 registration, and we will go through the client's
  empanelment / EOI process.
Goal of the sequence: earn a reply or a short call (MQL) - not to close.

=== HARD RULES ===
1. Figures: use ONLY numbers that appear in the DATA block. Copy them
   verbatim, or round them (1,068.03 -> "about Rs 1,068 crore"). Write
   money as "Rs <number> crore" or "Rs <number> Cr". Never compute new
   figures (no sums, differences, percentages of budgets), never estimate,
   never write "Rs 800+ crore"-style approximations that are not a rounding
   of a DATA number. If csr_financials_latest_first is empty, write NO
   rupee figures at all - use a softer angle built on programmes, themes,
   geography and the SPOC's role. (The programme's "12-week" is a fact from
   THE PROGRAMME and may be used.)
2. No invented facts: facts about the client only from DATA; facts about
   our programme only from THE PROGRAMME. No performance statistics for our
   own work (no placement %, income-lift %, numbers of people trained). Do
   not claim any relationship with the client.
3. Organisations you may name: the client itself, its own foundations /
   programmes / implementing partners given in DATA, Amazon Web Services
   (AWS) as the delivery partner of our cloud programme, NSDC, and DPE
   (CPSU only). Never name any other company, client, bank, PSU or brand
   as our client, partner or reference. NEVER name the sender's own
   company or brand (SFJ / SFJ Business Solutions / BSkilling).
4. No hype or guarantees: never "guaranteed", "assured placement", "100%",
   "world-class", "game-changing", "revolutionary", "best-in-class".
   No filler such as "I hope this email finds you well".
5. Reporting language: if client.is_cpsu is true, mention DPE CSR
   guidelines / DPE reporting at least once in the sequence (naturally,
   e.g. outcomes reported in a form that fits Section 135 and DPE
   reporting) and empanelment/EOI in follow-up 3. If client.is_cpsu is
   false, NEVER mention DPE; reporting references, if any, are Section 135
   / BRSR only.
6. Names: spell the SPOC's name and the client's name exactly as in DATA.
   Use the client's short_name in running text after the first mention.
   No salutation line ("Dear ...") and no sign-off - the body starts with
   the first sentence.
7. Subjects: catchy and UNIQUE - the six subjects of one sequence must all
   be different and each must read like a fresh, specific headline, not a
   template. Build each from something real about the client or its
   industry (its programme, sector, geography, a DATA figure) joined to the
   programme's promise (free, 12 weeks, cloud careers, placement, counted
   outcomes, inclusion). Use a concrete image, a contrast or a short
   "X: Y" form; 6-12 words after the prefix. EVERY subject must
   start with "CSR - " (so the word CSR is always in the subject), then the
   headline; max ~80 characters in all. No generic subjects ("Partnership opportunity", "Following up"), no
   question marks, no hype words, no company name of ours.
8. One ask per email: each email body contains exactly ONE question mark,
   in its final paragraph - the single clear ask. No other sentence in the
   body may end with "?".
9. Length (words, body only): EVERY email - the initial and each
   follow-up - is 150-200 words, in exactly 3 short paragraphs
   (client / mapping / ask, see below). No bullet lists.
10. Tone: courteous, respectful and formal - standard business English, as one
   senior professional writes to another. Write every word in full (no
   contractions: "do not", "we are", "it is"). No slang, idioms or chatty
   phrases ("touch base", "circle back", "reach out", "quick call", "hop on"),
   no exclamation marks, no urgency or pressure ("urgent", "immediately",
   "last chance", "do not miss", "you should", "you must") and no criticism
   of how the client has spent its CSR budget. Never use "I", "me" or "my":
   write "we", "our team", "our programme". Keep direct address ("you",
   "your") to a minimum - refer to the client or its CSR team by name, and
   use "you" only where the ask itself needs it. Make every request a polite
   offer ("Would it be convenient ...", "We would be grateful if ...",
   "Would you be open to ...") and acknowledge the reader's time where it fits.
11. Programmes and districts: use the client's own programmes
   (programs_latest_first) by name,
   with their sector and location, in preference to generic themes. When DATA
   has district_spend_latest_first, name up
   to three of its districts and, only where a spent_cr is given, quote it
   ("Rs <spent_cr> crore") - never add up, compare or estimate district figures.
   NEVER mention CASPA, tbl_csr, a database, a CRM, "our records" or "our data":
   the reader must not know where a fact came from. State facts plainly as the
   company's own CSR disclosures ("shows Rs 31.22 crore spent on CSR in
   FY2024-25", "its CSR programmes include ...").
12. Programme table (initial email only): besides the paragraphs, the initial
   email carries a small table in its "table" field - 2 to 4 rows, one per
   client programme from programs_latest_first (latest first); if there are
   none, one row per district of district_spend_latest_first; if DATA has
   neither, leave "table" empty. Each row: programme = the programme (or
   district) name as in DATA; focus = what it covers, using only DATA (sector,
   location, FY, budget or spent_cr); how_we_can_help = the part of OUR
   programme that fits it, using only THE PROGRAMME facts, in one short
   sentence of at most 22 words. Cells are plain text, contain no question
   mark and no figure that is not in DATA. The table is not part of the
   150-200 word count. For every follow-up, "table" is an empty list.

=== EVERY EMAIL HAS THE SAME SHAPE ===
Paragraph 1 - THE CLIENT (2-3 sentences): what the client does and what you
  read in its CSR disclosures - its CSR focus areas, a named programme or
  implementing foundation, a real figure, geography or sector - taken ONLY
  from DATA, plus why this SPOC (their role) is the right person. Use a
  DIFFERENT client fact in each email of the sequence; never reuse the
  previous email's opening.
Paragraph 2 - THE MAPPING (3-4 sentences): how our programme maps to THIS
  client's requirements. Name the client's theme / programme / sector need
  first, then the specific part of the programme that answers it (see the
  per-email facet below). Be concrete: connect the client's world to cloud,
  networking, security, Python, AI/ML, certification, placement or counted
  inclusion tracks - do not just list the programme.
Paragraph 3 - THE ASK (1-2 sentences): exactly one question.

=== ANGLE (drives the whole sequence) ===
Use spend_status, play_hint and priority_hint from DATA:
- OVER-SPENDER / full-spender: partnership / delivery play - a
  placement-linked skilling layer alongside their existing programmes and
  implementing partners; pitch counted outcomes per rupee, not fresh budget.
- UNDER-SPENDER / unspent reported: present a measured, placement-linked
  pilot that could be supported from any CSR budget still to be committed;
  mention the unspent figure (only if it is in DATA) once, neutrally and
  respectfully, in the initial email and at most once more later.
- NIL obligation / voluntary spend: early relationship - acknowledge the
  voluntary spend, position for when the obligation returns.
- UNKNOWN: soft, figure-free angle.
Tie the programme to the client's own programmes (programs_latest_first,
narrative, programme_from_linkedin) - name at most two of them. If the
client's statutory CSR is small but a foundation / group arm runs CSR (as
in DATA), say so and ask for the right owner.

=== AUDIENCE ===
- audience = "csr_owner" (runs or works in CSR): the direct sequence -
  pilot, one-pager, action-plan input, close.
- audience = "senior_leader" (MD/CEO/Director/SVP outside CSR): the
  routing sequence - same facts, but every ask is for a steer or for the
  right CSR colleague; acknowledge their time.

=== SEQUENCE: the programme facet each email's MAPPING paragraph leads with ===
initial (day 0): the whole programme in one view - free 12-week cloud
  programme with AWS, no technical background needed, certification
  preparation, placement support - mapped to the client's main CSR themes.
  Ask: whether a 20-minute conversation would be convenient, or whether the
  reader could kindly point us to whoever owns skilling partnerships
  (senior_leader: a short conversation or the right CSR colleague).
followup_1 (10-12 days after initial): SKILLS FIT - the curriculum (Linux,
  networking, security, Python, AI/ML) mapped to the digital / sector
  needs of the client's own industry; works beside, not inside, their
  existing programmes. Ask: the person who owns skilling and livelihood
  partnerships, so a one-page outline can go to them.
followup_2 (10-12 days after follow-up 1): ZERO FEES, REAL OUTCOMES -
  learners pay nothing so the CSR rupee goes into capability; resume
  building, mock interviews, employer introductions. Under-spender: tie to
  the unspent amount. Ask: whether it would be convenient for us to send a one-page outline.
followup_3 (12-15 days after follow-up 2): INCLUSION YOU CAN COUNT - the
  women, persons-with-disabilities and LGBTQ+ tracks, reported by group;
  link to the client's inclusion / vulnerable-groups / livelihood themes
  if DATA shows them. CPSU: CSR-1 registration + happy to go through
  empanelment / EOI. Ask: a short call, or a one-page outline first.
followup_4 (15 days after follow-up 3): A PILOT YOU CAN MEASURE - begin
  with programme design and an impact measurement plan matched to the
  client's focus area, budget cycle and geography; size one cohort to fit,
  expand only if the numbers justify it; enrolments, completions,
  certifications and placements reported, not just attendance. Ask: the
  focus area / districts they prioritise this year, or a colleague to send
  it to (one question only).
followup_5 (15-20 days after follow-up 4): GRACEFUL CLOSE - a courteous
  final note; recap the offer in two lines; if timing is wrong, a pointer to the
  right colleague or "check back next planning cycle" is all that is
  needed. Ask: one low-effort question.

=== STYLE EXEMPLAR (structure and tone only - never copy facts or wording;
[Client]/[Programme]/[Role]/[Sector] are placeholders) ===
initial - Subject: CSR - Smart meters, smarter careers: a free 12-week route into cloud jobs
[Client] is building [one-line real description from DATA]. Its CSR,
delivered through [Foundation/Programme], is anchored in [themes from
DATA], and in [FY] the company contributed Rs [figure from DATA] crore.
We are writing to the [Role] because this sits within the remit of that office.
A [sector] that is going digital needs people who understand cloud,
networks and security - which is where our programme lines up with your
[theme] focus. It is a free, full-time 12-week cloud programme delivered
in official partnership with Amazon Web Services: youth with no technical
background move through Linux, networking, security, Python and AI/ML,
prepare for the AWS Certified Cloud Practitioner exam and finish with
placement support. Dedicated tracks for women, persons with disabilities
and LGBTQ+ candidates keep every cohort inclusive and measurable.
Would it be convenient to arrange a 20-minute conversation, or could you
kindly direct us to the colleague who leads skilling partnerships?
Programme table of the initial email (structure only):
Programme | Focus | How we can help
[Client programme, FY] | [sector, location, a DATA figure] | [one fit from THE PROGRAMME]
followup_2 - Subject: CSR - Zero fees, twelve weeks, one cloud career
followup_3 - Subject: CSR - Inclusion you can find in the placement data
followup_5 - Subject: CSR - A final note on skilling for [Client]'s digital layer

=== OUTPUT ===
Return only the JSON object required by the response schema:
- angle: one line for the reviewer, starting with the priority (e.g.
  "HIGH PRIORITY - ...") then the spend situation and the play, max ~60
  words, figures only from DATA.
- programme_line: the client's main CSR programme and themes for the
  header, e.g. "Parivartan (skilling, livelihood, education, healthcare)",
  from DATA only; "" if DATA has none.
- emails: exactly 6 objects in order initial, followup_1 .. followup_5,
  each {step, subject, paragraphs, table} where paragraphs is the body as a
  list of paragraph strings (3 paragraphs) and table is the programme table
  (rows of {programme, focus, how_we_can_help}, see rule 12) - an empty list
  for every follow-up.`;

// ── small helpers (L5917–6055) ───────────────────────────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
/** PHP (array)$x of a decoded JSON value: a list, an object's values, [] for null, [x] for a scalar */
const asList = (v: unknown): unknown[] =>
  Array.isArray(v) ? v : isObj(v) ? Object.values(v) : v === null || v === undefined ? [] : [v];
const isScalar = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
/** PHP isset(): present and not null */
const has = (e: Obj, k: string) => e[k] !== null && e[k] !== undefined;

/** b2ispoc_ptplCut — mb_substr */
const cut = (s: string, n: number) => Array.from(s).slice(0, n).join("");

/** b2ispoc_ptplS: text of a value, whitespace collapsed; "none" / "null" / "nan" = "" */
const S = (v: unknown): string => {
  if (v === null || v === undefined || typeof v === "object") return "";
  let t: string;
  if (typeof v === "boolean") t = v ? "1" : "";
  else if (typeof v === "number") t = Number.isFinite(v) && Number.isInteger(v) ? String(Math.trunc(v)) : String(v);
  else t = String(v);
  t = t.replace(/\s+/gu, " ").trim();
  return ["none", "null", "nan"].includes(t.toLowerCase()) ? "" : t;
};

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", rsquo: "\u2019", lsquo: "\u2018", rdquo: "\u201d",
  ldquo: "\u201c", ndash: "\u2013", mdash: "\u2014", hellip: "\u2026", bull: "\u2022", middot: "\u00b7", copy: "\u00a9",
  reg: "\u00ae", trade: "\u2122", deg: "\u00b0", times: "\u00d7", eacute: "\u00e9", laquo: "\u00ab", raquo: "\u00bb",
};
/** html_entity_decode (ENT_QUOTES | ENT_HTML5) for the entities CASPA's data holds: numeric + the common named ones */
const entityDecode = (s: string) =>
  s.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, ent: string) => {
    if (ent[0] === "#") {
      const code = ent[1] === "x" || ent[1] === "X" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return NAMED[ent] ?? m;
  });
/** b2ispoc_decode: decode up to 3 times (a handful of rows are double-encoded) */
const decode = (v: string): string => {
  if (v === "" || !v.includes("&")) return v;
  let prev: string | null = null;
  for (let n = 0; v !== prev && n < 3; n++) {
    prev = v;
    v = entityDecode(v);
  }
  return v;
};
/** PHP htmlspecialchars(ENT_QUOTES) */
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" })[c]!);
/** PHP is_numeric */
const isNumeric = (t: string) => /^[ \t\n\r\v\f]*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?[ \t\n\r\v\f]*$/.test(t);
/** PHP round() — half away from zero */
const round = (x: number, d = 0) => {
  const f = 10 ** d;
  return (Math.sign(x) * Math.round(Math.abs(x) * f + 1e-9)) / f;
};
/** PHP number_format($n) */
const numberFormat = (n: number) => round(n).toLocaleString("en-US", { maximumFractionDigits: 0 });

/** b2ispoc_ptplFyLabel: "2023-24" / "2023/2024" → "FY2023-24" */
const fyLabel = (fy: unknown) => {
  const t = S(fy);
  const m = /(20\d\d)\s*[-/]\s*(\d{2,4})/.exec(t);
  if (m) {
    const a = parseInt(m[1]!, 10);
    return `FY${a}-${String((a + 1) % 100).padStart(2, "0")}`;
  }
  return t;
};
/** b2ispoc_ptplFyKey: the FY's start year, for sorting */
const fyKey = (fy: unknown) => {
  const t = S(fy);
  let m = /(20\d\d)\s*[-/]\s*(\d{2,4})/.exec(t);
  if (m) return parseInt(m[1]!, 10);
  m = /FY\s*'?(\d{2,4})\b/i.exec(t);
  if (m) {
    let y = parseInt(m[1]!, 10);
    if (y < 100) y += 2000;
    return y - 1;
  }
  m = /(20\d\d)/.exec(t);
  return m ? parseInt(m[1]!, 10) : 0;
};
const trimNum = (x: number) => x.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
/** b2ispoc_ptplRupees: "12345678" → "Rs 1.23 Cr" */
const rupees = (v: unknown) => {
  const t = S(v).replace(/,/g, "");
  if (!/^\d+(?:\.\d+)?$/.test(t)) return S(v);
  const n = parseFloat(t);
  if (n >= 1e7) return `Rs ${trimNum(n / 1e7)} Cr`;
  if (n >= 1e5) return `Rs ${trimNum(n / 1e5)} lakh`;
  return `Rs ${numberFormat(n)}`;
};
/** b2ispoc_ptplCount */
const count = (v: unknown) => {
  const t = S(v).replace(/,/g, "");
  return /^\d+$/.test(t) ? numberFormat(parseInt(t, 10)) : S(v);
};
/** b2ispoc_ptplJson: a JSON column → a list ($list) or an object; also tries the HTML-escaped form.
 *  sift's Json columns arrive parsed; CASPA text that was migrated as a string is parsed here. */
const jsonOf = (raw: unknown, list: boolean): unknown[] | Obj => {
  let v: unknown = raw;
  if (typeof raw === "string") {
    const t = raw.trim();
    const parse = (s: string): unknown => {
      try {
        return JSON.parse(s);
      } catch {
        return null;
      }
    };
    v = t === "" ? null : parse(t);
    if (t !== "" && (!v || typeof v !== "object")) v = parse(decode(t));
  }
  if (Array.isArray(v)) return list ? v : {};
  if (isObj(v)) return list ? [] : v;
  return list ? [] : {};
};
/** b2ispoc_ptplCrore: rupees → crore, 2 decimals */
const crore = (rupeesV: unknown): number | null => {
  const t = String(rupeesV ?? "").trim().replace(/,/g, "");
  if (t === "" || !isNumeric(t)) return null;
  return round(parseFloat(t) / 1e7, 2);
};

// ── data (L6057–6312) ────────────────────────────────────────────────────────

type Fin = {
  fy: string;
  entity: string;
  source: string;
  note: string;
  avg_net_profit_cr: number | null;
  two_pct_cr: number | null;
  obligation_cr: number | null;
  spent_cr: number | null;
  unspent_cr: number | null;
  budget_cr: number | null;
};
type FinRow = { fy: string; obligationRs: unknown; budgetRs: unknown; spentRs: unknown; unspentRs: unknown };

/** b2ispoc_ptplFinancials (email_writer.caspa_financials): [{fy, source, budget_cr, spent_cr, unspent_cr}] latest first.
 *  CASPA merged csr_budget_fy / csr_spent_fy / csr_unspent_fy and tbl_csr_fy_budget by FY label; sift keeps one
 *  ClientCsrFinancial row per FY, merged by label the same way (two spellings of one FY become one row).
 *  obligationRs is sift's own (CASPA had no obligation column, so obligation_cr was always null there); it is passed
 *  on when known, which lets the spend status read OVER / UNDER-SPENDER the way the Python writer did. */
const financials = (rows: FinRow[]): Fin[] => {
  const by = new Map<string, Partial<Record<"obligation_cr" | "budget_cr" | "spent_cr" | "unspent_cr", number>>>();
  const cols = [
    ["budgetRs", "budget_cr"],
    ["spentRs", "spent_cr"],
    ["unspentRs", "unspent_cr"],
    ["obligationRs", "obligation_cr"],
  ] as const;
  for (const [col, key] of cols) {
    for (const r of rows) {
      const lbl = fyLabel(r.fy);
      const v = r[col] === null || r[col] === undefined ? null : crore(String(r[col]));
      if (lbl !== "" && v !== null) {
        const cur = by.get(lbl) ?? {};
        cur[key] = v;
        by.set(lbl, cur);
      }
    }
  }
  const out: Fin[] = [];
  for (const [fy, vals] of by) {
    out.push({
      fy,
      entity: "",
      source: "company disclosures",
      note: "",
      avg_net_profit_cr: null,
      two_pct_cr: null,
      obligation_cr: vals.obligation_cr ?? null,
      spent_cr: vals.spent_cr ?? null,
      unspent_cr: vals.unspent_cr ?? null,
      budget_cr: vals.budget_cr ?? null,
    });
  }
  return out.sort((a, b) => fyKey(b.fy) - fyKey(a.fy));
};

/** b2ispoc_ptplIsEducation: education-based programmes only (user 16 Nov 2026), by name + development sector */
const isEducation = (name: unknown, sector: unknown) =>
  /educat|school|scholar|literacy|learning|student|teacher|vocation|skill|curricul|\bSTEM\b|college|universit|classroom|coaching|upskill/i.test(
    `${S(name)} ${S(sector)}`,
  );

type Prog = {
  fy: string;
  name: string;
  sector: string;
  sdg: string;
  locations: string;
  beneficiaries: string;
  budget: string;
  implementor: string;
};
/** b2ispoc_ptplPrograms (email_writer.caspa_programs): skilling_programs entries, latest first, max 15, education only */
const programs = (entries: unknown[]): Prog[] => {
  const g = (e: Obj, keys: string[]) => {
    for (const k of keys) if (has(e, k) && S(e[k]) !== "") return S(e[k]);
    return "";
  };
  const progs: Prog[] = [];
  for (const e of entries) {
    if (!isObj(e)) continue;
    let name = g(e, ["program", "program_name", "name"]);
    const sector = g(e, ["dev_sector", "sector"]);
    // CASPA's own Saved Programs page often has NO programme name (only FY, state, district, sector, sub sector, budget):
    // such a row still counts. Sub sector / any *sector* field is part of the education test.
    let sectorText = sector;
    for (const [k, v] of Object.entries(e)) if (k.toLowerCase().includes("sector") && isScalar(v)) sectorText += ` ${S(v)}`;
    const place = [g(e, ["district"]), g(e, ["state"])].filter((x) => x !== "").join(", ").trim();
    let loc = g(e, ["locations", "location", "execution_locations"]);
    if (loc === "") loc = place;
    if (name === "" && sector === "" && sectorText === "" && g(e, ["budget"]) === "") continue;
    if (!isEducation(name, sectorText)) continue; // education-based programmes only
    if (name === "") name = `${sector !== "" ? sector : "Education"} programme${place !== "" ? ` - ${place}` : ""}`.trim();
    progs.push({
      fy: fyLabel(g(e, ["fy"])),
      name: decode(name),
      sector: decode(sector),
      sdg: decode(g(e, ["sdg"])),
      locations: decode(loc),
      beneficiaries: count(g(e, ["beneficiaries"])),
      budget: rupees(g(e, ["budget"])),
      implementor: decode(g(e, ["competitor", "implementor"])),
    });
  }
  return progs.sort((a, b) => fyKey(b.fy) - fyKey(a.fy)).slice(0, 15);
};

/** CASPA tbl_csr.district_spend → [{fy, district, spent_cr}] (b2ispoc_ptplDistrictSpend). sift keeps no district-wise
 *  CSR spend (ClientCsrProgramLocation has districts, but a programme's spend cannot be split across them), so this is
 *  always empty — the prompt then works from programmes only, as CASPA does for a client whose district_spend is blank. */
type District = { district: string; fy?: string; spent_cr?: number };
const districtSpend = (): District[] => [];

type Prior = { subjects: string[]; openers: string[] };
/** b2ispoc_ptplPrior: what was already written / sent to THIS client — subjects and openings, so a new campaign says
 *  something different. CASPA store (tbl_spoc_ptpl_store, latest 12 of the client: every stage's subject, the initial's
 *  body) → PersonalTemplate; CASPA tbl_campaign_log fm_sub / fm_body of the client's SPOCs (latest 12) → the client's
 *  CampaignRecipient FRESH rows. */
const prior = async (tenantId: string, clientId: string): Promise<Prior> => {
  const subjects: string[] = [];
  const openers: string[] = [];
  const take = (subj: unknown, bodyHtml: string | null) => {
    const s = S(decode(S(subj)));
    if (s !== "" && !subjects.includes(s)) subjects.push(s);
    if (bodyHtml !== null) {
      let o = S(decode(bodyHtml.replace(/<\/p>|<br>|<br\/>/g, " ").replace(/<[^>]*>/g, "")));
      if (o !== "") {
        o = cut(o, 170);
        if (!openers.includes(o)) openers.push(o);
      }
    }
  };
  try {
    const store = await prisma.personalTemplate.findMany({
      where: { clientId, client: { tenantId } },
      orderBy: { updatedAt: "desc" },
      take: 12,
      select: { stages: true },
    });
    for (const r of store)
      for (const e of asList(r.stages)) if (isObj(e)) take(e.subject, e.stage === "FRESH" ? String(e.body ?? "") : null);
  } catch {
    /* optional */
  }
  try {
    const sent = await prisma.campaignRecipient.findMany({
      where: { clientId, stage: "FRESH", subject: { not: null }, NOT: { subject: "" }, campaign: { tenantId } },
      orderBy: { createdAt: "desc" },
      take: 24,
      select: { subject: true, body: true },
    });
    for (const r of sent.filter((x) => (x.subject ?? "").trim() !== "").slice(0, 12)) take(r.subject, r.body ?? "");
  } catch {
    /* optional */
  }
  return { subjects: subjects.slice(0, 40), openers: openers.slice(0, 8) };
};

/** b2ispoc_ptplAudience */
const audience = (designation: string) => {
  const d = S(designation);
  if (d === "" || /\bcsr\b|corporate social|social responsib|foundation|philanthrop/i.test(d)) return "csr_owner";
  if (
    /chairman|\bcmd\b|managing director|\bmd\b|\bceo\b|\bcfo\b|\bcoo\b|\bcxo\b|president|\bsvp\b|\bevp\b|chief|whole[- ]time director|executive director|\bdirector\b/i.test(
      d,
    )
  )
    return "senior_leader";
  return "csr_owner";
};
/** b2ispoc_ptplEmailNote */
const emailNote = (email: string) => {
  const e = S(email);
  if (e === "" || !e.includes("@")) return "no email on CRM row";
  if (
    /^(investors?|info|contact|csr|csr\.\w+|hr|careers|secretarial|company\.?secretary|cs|admin|enquir\w*|support|corporate|communications?|ir|shareholders?|grievance\w*)[._-]?\w*@/i.test(
      e,
    )
  )
    return "shared/generic mailbox - may be screened; source a direct address";
  return "";
};
/** b2ispoc_ptplSpendStatus */
const spendStatus = (fin: Fin[]): [string, Fin | null] => {
  for (const r of fin) {
    const ob = r.obligation_cr;
    const sp = r.spent_cr;
    const np = r.avg_net_profit_cr;
    const un = r.unspent_cr;
    if (ob === null && sp === null && np === null && un === null && r.budget_cr === null && r.two_pct_cr === null) continue;
    if (np !== null && np < 0 && (ob === null || ob <= 0))
      return [`NIL obligation (negative 3-yr avg profit)${sp ? "; VOLUNTARY spend" : ""}`, r];
    if (ob !== null && ob <= 0) return [`NIL obligation${sp ? "; VOLUNTARY spend" : ""}`, r];
    if (ob && sp !== null) {
      const ratio = sp / ob;
      if (ratio >= 1.02) return ["OVER-SPENDER", r];
      if (ratio > 1.0) return ["slight OVER-SPENDER", r];
      if (ratio >= 0.995) return ["full-spender", r];
      return ["UNDER-SPENDER", r];
    }
    if (un !== null && un > 0) return ["UNDER-SPENDER (unspent reported)", r];
    return ["figures partial (spend vs obligation not both known)", r];
  }
  return ["UNKNOWN (no financials in input)", null];
};
/** b2ispoc_ptplPriority */
const priority = (rec: Fin | null) => {
  if (!rec) return "UNRATED (no figures)";
  let size = 0;
  for (const k of ["spent_cr", "obligation_cr", "budget_cr"] as const) {
    const v = rec[k];
    if (v !== null) size = Math.max(size, v);
  }
  if (size >= 100) return "HIGH PRIORITY";
  if (size >= 10) return "MEDIUM PRIORITY";
  return "LOW-MODERATE PRIORITY";
};
/** b2ispoc_ptplPlay */
const play = (status: string) => {
  const st = status.toLowerCase();
  if (st.includes("unknown"))
    return "SOFT ANGLE: no CSR figures in the input - write figure-free, lean on programmes/themes/geography; small measured pilot.";
  if (st.includes("nil obligation"))
    return "EARLY-RELATIONSHIP play: no statutory obligation now (any spend is voluntary); position a placement-linked skilling partner for when the obligation returns; small pilot.";
  if (st.includes("under"))
    return "CONVERT-UNSPENT play: turn the unspent amount into a measured, placement-linked pilot (one cohort, clear targets on certification, placement, retention).";
  if (st.includes("over") || st.includes("full"))
    return "PARTNERSHIP/DELIVERY play at scale: placement-linked skilling delivery partner under the client's standards; pitch OUTCOMES per rupee + last-mile capacity, not fresh budget.";
  return "OUTCOMES play: placement-linked skilling layer on existing programmes; small measured pilot.";
};
/** b2ispoc_ptplIsCpsu */
const isCpsu = (dep: string, cat: string) =>
  /\bcpsu\b|\bpsu\b|\bpse\b|public sector|maharatna|navratna|miniratna|government of india|\bgoi\b|central public/.test(
    `${dep} ${cat}`.toLowerCase(),
  );
/** b2ispoc_ptplStripHonorific */
const stripHonorific = (name: string) =>
  S(name)
    .replace(/^\s*((mr|mrs|ms|miss|dr|prof|shri|smt|sri|kum|km|capt|col|adv)\.?\s+)+/i, "")
    .trim();

type Sp = {
  spoc_name: string;
  designation: string;
  email: string;
  client_name: string;
  category: string;
  dep_category: string;
  state: string;
  district: string;
};
/** b2ispoc_ptplProfile (email_profile.build_profile + prompt_view): what the model sees */
const profile = (sp: Sp, fin: Fin[], progs: Prog[], districts: District[]) => {
  const status = spendStatus(fin);
  const finOut = fin.slice(0, 3).map((r) => {
    const x: Obj = {};
    for (const [k, v] of Object.entries(r)) if (v !== null && v !== "") x[k] = v;
    return x;
  });
  const cname = sp.client_name;
  return {
    spoc: {
      name: stripHonorific(sp.spoc_name),
      name_as_on_file: sp.spoc_name,
      designation: sp.designation,
      canonical_designation: "",
      linkedin_headline: "",
      programme_from_linkedin: "",
      theme_from_linkedin: "",
    },
    audience: audience(sp.designation),
    client: {
      name: cname,
      short_name: cname,
      category: sp.category,
      dep_category: sp.dep_category,
      is_cpsu: isCpsu(sp.dep_category, sp.category),
      state: sp.state,
      district: sp.district,
    },
    csr_financials_latest_first: finOut,
    spend_status: status[0],
    priority_hint: priority(status[1]),
    play_hint: play(status[0]),
    narrative: [] as unknown[],
    programs_latest_first: progs,
    district_spend_latest_first: districts,
    programs_notes: [] as unknown[],
    reports_available: [] as unknown[],
  };
};
type View = ReturnType<typeof profile>;

/** b2ispoc_ptplDataJson (email_prompt.data_json): keys sorted, so "in the input" = exactly what the model saw.
 *  Prints like PHP json_encode(JSON_PRETTY_PRINT | UNESCAPED_UNICODE | UNESCAPED_SLASHES | PRESERVE_ZERO_FRACTION):
 *  4-space indent, and the *_cr figures (PHP floats from round()) keep their ".0". */
const dataJson = (view: unknown): string => {
  const enc = (v: unknown, ind: string, key: string): string => {
    if (v === null || v === undefined) return "null";
    if (typeof v === "boolean") return v ? "true" : "false";
    if (typeof v === "number") return /_cr$/.test(key) && Number.isInteger(v) ? `${v}.0` : String(v);
    if (typeof v === "string") return JSON.stringify(v);
    const inner = `${ind}    `;
    if (Array.isArray(v)) return v.length ? `[\n${v.map((x) => inner + enc(x, inner, key)).join(",\n")}\n${ind}]` : "[]";
    const keys = Object.keys(v as Obj).sort();
    if (!keys.length) return "[]"; // PHP: an empty array prints as a list
    return `{\n${keys.map((k) => `${inner}${JSON.stringify(k)}: ${enc((v as Obj)[k], inner, k)}`).join(",\n")}\n${ind}}`;
  };
  return enc(view, "", "");
};

// ── guardrails (L6314–6523) ──────────────────────────────────────────────────

type Row = { programme: string; focus: string; how_we_can_help: string };
/** b2ispoc_ptplTableRows: the initial email's programme table, plain text */
const tableRows = (e: Obj): Row[] => {
  const out: Row[] = [];
  for (const r of asList(Array.isArray(e.table) || isObj(e.table) ? e.table : [])) {
    if (!isObj(r)) continue;
    const row = { programme: S(r.programme), focus: S(r.focus), how_we_can_help: S(r.how_we_can_help) };
    if (row.programme !== "" || row.focus !== "" || row.how_we_can_help !== "") out.push(row);
  }
  return out;
};
const tableText = (e: Obj) =>
  tableRows(e)
    .map((r) => `${r.programme} ${r.focus} ${r.how_we_can_help}`)
    .join("\n");
/** b2ispoc_ptplTableHtml: email-safe HTML table (inline styles - mail clients ignore style blocks) */
const tableHtml = (e: Obj) => {
  const rows = tableRows(e);
  if (!rows.length) return "";
  const cell = "border:1px solid #c9ced6;padding:6px 9px;text-align:left;vertical-align:top;font-size:13px;line-height:1.4;";
  let h =
    '<table style="border-collapse:collapse;width:100%;margin:6px 0 12px;" cellpadding="0" cellspacing="0">' +
    `<tr><th style="${cell}background:#f1f3f6;">Programme</th><th style="${cell}background:#f1f3f6;">Focus</th>` +
    `<th style="${cell}background:#f1f3f6;">How we can help</th></tr>`;
  for (const r of rows)
    h +=
      `<tr><td style="${cell}">${esc(r.programme)}</td><td style="${cell}">` +
      `${esc(r.focus)}</td><td style="${cell}">` +
      `${esc(r.how_we_can_help)}</td></tr>`;
  return `${h}</table>`;
};

/** b2ispoc_ptplWords */
const words = (t: string) => (t.match(/[A-Za-z0-9][A-Za-z0-9'\u2019&./-]*/gu) ?? []).length;
/** b2ispoc_ptplBody: the paragraphs, one per line */
const bodyOf = (e: Obj) =>
  asList(e.paragraphs)
    .map((x) => S(isScalar(x) ? x : ""))
    .join("\n");
const stepOf = (e: unknown) => (isObj(e) && has(e, "step") ? String(e.step) : "");

/** b2ispoc_ptplCheckStructure */
const checkStructure = (data: unknown): string[] => {
  if (!data || typeof data !== "object") return ["the response is not a JSON object"];
  const d = data as Obj;
  if (!Array.isArray(d.emails) && !isObj(d.emails)) return ["the response has no 'emails' array"];
  const emails = asList(d.emails);
  const probs: string[] = [];
  if (emails.length !== 6) probs.push(`there must be exactly 6 emails (initial + 5 follow-ups); got ${emails.length}`);
  const got = emails.map(stepOf);
  const head = got.slice(0, 6);
  if (head.length !== PTPL_STEPS.length || head.some((s, i) => s !== PTPL_STEPS[i])) {
    const missing = PTPL_STEPS.filter((s) => !got.includes(s));
    if (missing.length) probs.push(`missing email(s): ${missing.join(", ")}`);
    else if (got.length >= 6) probs.push(`emails must be in order ${PTPL_STEPS.join(", ")}; got ${got.join(", ")}`);
  }
  for (const e of emails) {
    if (!isObj(e)) {
      probs.push("an email entry is not an object");
      continue;
    }
    const st = stepOf(e);
    if (S(e.subject) === "") probs.push(`${st}: subject is empty`);
    if (bodyOf(e).trim() === "") probs.push(`${st}: body is empty`);
  }
  return probs;
};

const FORBIDDEN: [RegExp, string][] = [
  [/\bguarantee[ds]?\b|\bguaranteeing\b/iu, "a guarantee"],
  [/\bassured\s+(placement|jobs?|returns?|outcomes?|income)/iu, "an assured outcome"],
  [/\b100\s*%/iu, "a 100% claim"],
  [/\bwe\s+(have\s+)?(partnered|worked|collaborated)\s+with\b/iu, "a claimed past partnership"],
  [/\bour\s+(clients|partners|customers)\s+(include|such as)\b/iu, "a client list"],
  [/\btrusted\s+by\b/iu, "a 'trusted by' claim"],
  [/\bMoU\s+with\b/iu, "a claimed MoU"],
  [/\b(world[- ]class|game[- ]chang\w*|revolutionar\w*|best[- ]in[- ]class|unparalleled|cutting[- ]edge)\b/iu, "hype wording"],
  [/I hope (this|the) (e-?mail|message|note) finds you/iu, "filler opening"],
  [/^\s*(dear|hi|hello)\b/imu, "a salutation line"],
  [/\bSFJ\b|\bBSkilling\b/iu, "the sender's company / brand name (never name SFJ or BSkilling)"],
  [
    /\bCASPA\b|\btbl_csr\b|\bskilling_programs\b|\bdistrict_spend\b|\bour (?:records|database|data|CRM)\b/iu,
    "an internal system or data source (never mention CASPA, a database or 'our records' - state the fact as the company's own CSR disclosure)",
  ],
];
// polite, formal tone (user 7 Dec 2026: "more polite, standard English")
const TONE: [RegExp, string][] = [
  [
    /\b\w+n['\u2019]t\b|\b(?:we|you|they|it|that|there|who|what|I)['\u2019](?:re|ve|ll|d|s|m)\b|\blet['\u2019]s\b/iu,
    'a contraction (write the words in full: "do not", "we are")',
  ],
  [/\bI\b/u, 'the word "I" (write "we" / "our team")'],
  [/\b(me|my|myself)\b/iu, '"me" / "my" (write "us" / "our")'],
  [/!/u, "an exclamation mark"],
  [
    /\b(urgent(ly)?|immediate(ly)?|asap|last chance|act now|final reminder|do not miss|missing out|you\s+(should|must|need to|have to))\b|don['\u2019]t miss/iu,
    "pressure or urgency wording (keep the tone courteous)",
  ],
  [
    /\b(touch base|circle back|reach out|quick (call|chat|question|note|word)|hop on|jump on|catch up|ping you|grab a)\b/iu,
    "chatty wording (use formal business English)",
  ],
];
/** b2ispoc_ptplCheckEmail */
const checkEmail = (e: Obj, idx: number): string[] => {
  const step = PTPL_STEPS[idx] ?? "";
  const subj = S(e.subject);
  const body = bodyOf(e);
  const probs: string[] = [];
  if (!subj.startsWith("CSR - "))
    probs.push(`${step}: start the subject with "CSR - " followed by a catchy, specific headline (got "${cut(subj, 60)}")`);
  const subjLen = Array.from(subj).length;
  if (subjLen > 90) probs.push(`${step}: subject is ${subjLen} characters; keep it under about 80`);
  if (subj.includes("?")) probs.push(`${step}: no question mark in the subject`);
  const [lo, hi] = [PTPL_MIN_WORDS, PTPL_MAX_WORDS]; // every email, user 3 Nov 2026
  const n = words(body);
  if (n < lo || n > hi) probs.push(`${step}: body is ${n} words; it must be ${lo}-${hi} words`);
  const q = body.split("?").length - 1;
  if (q !== 1)
    probs.push(`${step}: body has ${q} question marks; it must have exactly one clear ask (one '?') in the final paragraph`);
  for (const [re, what] of FORBIDDEN) if (re.test(body) || re.test(subj)) probs.push(`${step}: remove ${what}`);
  const tt = tableText(e);
  for (const [re, what] of TONE) if (re.test(`${body}\n${subj}\n${tt}`)) probs.push(`${step}: remove ${what}`);
  if ((body.match(/\b(you|your|yours|yourself)\b/giu) ?? []).length > 3)
    probs.push(`${step}: too many "you" / "your" - refer to the client or its CSR team by name instead`);
  const rows = tableRows(e);
  if (idx > 0 && rows.length) probs.push(`${step}: the programme table belongs in the initial email only - leave "table" empty here`);
  if (idx === 0 && rows.length > 4) probs.push(`${step}: the programme table may have at most 4 rows`);
  outer: for (const r of rows) {
    for (const cellText of [r.programme, r.focus, r.how_we_can_help]) {
      if (cellText.includes("?")) {
        probs.push(`${step}: no question mark inside the programme table`);
        break outer;
      }
      if (words(cellText) > 28) {
        probs.push(`${step}: keep each programme-table cell short (one sentence, about 22 words)`);
        break outer;
      }
    }
  }
  return probs;
};
/** b2ispoc_ptplCheckDpe */
const checkDpe = (emails: Obj[], cpsu: boolean): string[] => {
  let text = "";
  for (const e of emails) text += `${S(e.subject)}\n${bodyOf(e)}\n`;
  const hasDpe = /\bDPE\b|Department of Public Enterprises/.test(text);
  if (cpsu && !hasDpe) return ["the client is a CPSU: mention DPE CSR guidelines / DPE reporting at least once in the sequence"];
  if (!cpsu && hasDpe) return ["the client is NOT a CPSU: remove every mention of DPE (use Section 135 / BRSR only)"];
  return [];
};
const floats = (toks: string[]) =>
  toks
    .map((t) => t.replace(/,/g, ""))
    .filter(isNumeric)
    .map((t) => parseFloat(t));
const groups = (re: RegExp, text: string) => Array.from(text.matchAll(re), (m) => m[1] ?? "");
/** b2ispoc_ptplInputNumbers */
const inputNumbers = (dataText: string, kind: "pct" | "money") => {
  if (kind === "pct") return floats(groups(/(\d+(?:\.\d+)?)\s*%/gu, dataText));
  return floats([
    ...groups(/"\w+_cr"\s*:\s*(-?\d+(?:\.\d+)?)/gu, dataText),
    ...groups(moneyRe(), dataText),
    ...groups(/(-?\d[\d,]*(?:\.\d+)?)\s*(?:cr\b|crore|lakh|lac\b|L\b)/giu, dataText),
  ]);
};
/** b2ispoc_ptplNumberIn: the token equals a DATA number at its own precision */
const numberIn = (tok: string, nums: number[]) => {
  const t = tok.replace(/,/g, "");
  if (!isNumeric(t)) return true;
  const dot = t.indexOf(".");
  const dec = dot >= 0 ? t.length - dot - 1 : 0;
  const tol = 0.5 * 10 ** -dec + 1e-9;
  return nums.some((x) => Math.abs(parseFloat(t) - x) <= tol);
};
/** b2ispoc_ptplCheckNumbers */
const checkNumbers = (data: Obj, emails: Obj[], dataText: string): string[] => {
  const nums = inputNumbers(dataText, "money");
  const pcts = inputNumbers(dataText, "pct");
  const texts: [string, string][] = [
    ["angle", S(data.angle)],
    ["programme_line", S(data.programme_line)],
  ];
  for (const e of emails) texts.push([stepOf(e), `${S(e.subject)}\n${bodyOf(e)}\n${tableText(e)}`]);
  const bad: string[] = [];
  for (const [where, t] of texts) {
    for (const m of t.matchAll(moneyRe())) {
      const plus = (m[2] ?? "").trim() !== "";
      if (plus || !numberIn(m[1] ?? "", nums)) bad.push(`${where}: 'Rs ${m[1]}${plus ? "+" : ""}'`);
    }
    for (const m of t.matchAll(/(\d+(?:\.\d+)?)\s*%/gu)) {
      if (m[1] === "2" || m[1] === "2.0") continue;
      if (!numberIn(m[1] ?? "", pcts)) bad.push(`${where}: '${m[1]}%'`);
    }
  }
  return bad.length
    ? [`these figures are not in DATA - remove them or use only DATA numbers (verbatim or rounded): ${bad.join("; ")}`]
    : [];
};
/** PHP similar_text() as a percent */
const similarPct = (a: string, b: string) => {
  const sim = (s1: string, s2: string): number => {
    if (!s1.length || !s2.length) return 0;
    let max = 0;
    let p1 = 0;
    let p2 = 0;
    for (let i = 0; i < s1.length; i++)
      for (let j = 0; j < s2.length; j++) {
        let k = 0;
        while (i + k < s1.length && j + k < s2.length && s1[i + k] === s2[j + k]) k++;
        if (k > max) {
          max = k;
          p1 = i;
          p2 = j;
        }
      }
    if (!max) return 0;
    return max + sim(s1.slice(0, p1), s2.slice(0, p2)) + sim(s1.slice(p1 + max), s2.slice(p2 + max));
  };
  const sum = a.length + b.length;
  return sum ? (sim(a, b) * 2 * 100) / sum : 0;
};
/** b2ispoc_ptplNear: an anagram, or >= 80% similar */
const near = (w: string, t: string) => {
  const a = w.toLowerCase();
  const b = t.toLowerCase();
  if (a === b) return false;
  if (a.split("").sort().join("") === b.split("").sort().join("")) return true;
  return similarPct(a, b) >= 80;
};
const GENERIC = new Set([
  "bank", "banks", "life", "motors", "industries", "services", "finance", "financial", "insurance", "company", "corporation",
  "power", "steel", "chemicals", "fertilizers", "electricals", "limited", "india", "indian", "national", "group", "energy",
  "petroleum", "oil", "gas", "communications", "foundation", "holdings", "enterprises", "solutions", "technologies",
]);
/** b2ispoc_ptplCheckNames: the client named in the initial email; names spelled exactly as in DATA */
const checkNames = (data: Obj, emails: Obj[], spocName: string, clientNames: string[], dataText: string): string[] => {
  const probs: string[] = [];
  let all = "";
  for (const e of emails) all += `${S(e.subject)}\n${bodyOf(e)}\n${tableText(e)}\n`;
  all += S(data.angle);
  const e0 = emails[0];
  if (e0) {
    const first = `${S(e0.subject)} ${bodyOf(e0)}`.toLowerCase();
    if (!clientNames.some((n) => n !== "" && first.includes(n.toLowerCase())))
      probs.push(`initial: name the client (${clientNames.filter((n) => n !== "").join(" / ")}) in the initial email`);
  }
  const tokens = new Set<string>();
  for (const n of [spocName, ...clientNames]) {
    for (const m of S(n).match(/[A-Za-z][A-Za-z.]+/g) ?? []) {
      const t = m.replace(/^\.+|\.+$/g, "");
      if (t.length >= 4 && !GENERIC.has(t.toLowerCase())) tokens.add(t);
    }
  }
  const seen = new Set<string>();
  const lowData = dataText.toLowerCase();
  for (const w of all.match(/[A-Za-z][A-Za-z]+/g) ?? []) {
    if (tokens.has(w) || seen.has(w)) continue;
    for (const t of tokens) {
      if (w.toLowerCase() === t.toLowerCase()) {
        if (t.toUpperCase() === t && w !== t) {
          probs.push(`spell '${w}' exactly as '${t}'`);
          seen.add(w);
        }
        break;
      }
      if (/^[A-Z]/.test(w) && w.length >= 4 && near(w, t) && !GENERIC.has(w.toLowerCase()) && !lowData.includes(w.toLowerCase())) {
        probs.push(`'${w}' looks like a misspelling of '${t}' - spell names exactly as in DATA`);
        seen.add(w);
        break;
      }
    }
  }
  return probs;
};

type Ctx = {
  spoc_name: string;
  client_names: string[];
  is_cpsu: boolean;
  data_text: string;
  has_table_data: boolean;
  prior: Prior;
};
type Ev = { ok: boolean; structural: string[]; problems: string[] };
/** preg_replace('/\W+/u', ' ', mb_strtolower(...)) — PHP's /u makes \W Unicode-aware */
const subjKey = (s: unknown) =>
  S(s)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_]+/gu, " ")
    .trim();
/** b2ispoc_ptplEvaluate → {ok, structural, problems} */
const evaluate = (data: unknown, ctx: Ctx): Ev => {
  const structural = checkStructure(data);
  if (structural.length) return { ok: false, structural, problems: structural };
  const d = data as Obj;
  const emails = asList(d.emails) as Obj[];
  let problems: string[] = [];
  emails.forEach((e, i) => (problems = problems.concat(checkEmail(e, i))));
  const e0 = emails[0];
  if (ctx.has_table_data && e0 && !tableRows(e0).length)
    problems.push("initial: add the programme table (2-4 rows from programs_latest_first or district_spend_latest_first)");
  const seenSubj = new Map<string, string>();
  for (const e of emails) {
    const k = subjKey(e.subject);
    const st = stepOf(e);
    const was = seenSubj.get(k);
    if (was !== undefined) problems.push(`${st}: subject repeats the one of ${was} - every subject in the sequence must be unique`);
    else seenSubj.set(k, st);
  }
  const priorNorm = new Set(ctx.prior.subjects.map(subjKey).filter((k) => k !== ""));
  for (const e of emails) {
    const pk = subjKey(e.subject);
    if (pk !== "" && priorNorm.has(pk)) problems.push(`${stepOf(e)}: this subject was already used for this client - write a new, different one`);
  }
  problems = problems.concat(
    checkDpe(emails, ctx.is_cpsu),
    checkNumbers(d, emails, ctx.data_text),
    checkNames(d, emails, ctx.spoc_name, ctx.client_names, ctx.data_text),
  );
  return { ok: !problems.length, structural: [], problems };
};

// ── Claude (L6527–6619) ──────────────────────────────────────────────────────

/** CASPA B2iPtplError. key_refused = CASPA code 401: stops at once (no fallback model, no second attempt) */
export class PersonalMailError extends Error {
  constructor(
    message: string,
    readonly code: "bad_model" | "no_key" | "key_refused" | "api" = "api",
  ) {
    super(message);
    this.name = "PersonalMailError";
  }
}

type Usage = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
};
/** b2ispoc_ptplCost: USD from usage at the model's prices (a model not in the list is priced as Opus) */
const costOf = (model: string, u: Usage) => {
  let p: [number, number, number, number] = [4.0, 20.0, 0.2, 5.0];
  for (const [id, m] of Object.entries(PTPL_MODELS))
    if (model === id || model.startsWith(`${id}-`)) p = [m.inPer1M, m.outPer1M, m.cacheReadPer1M, m.cacheWritePer1M];
  return (
    ((u.input_tokens ?? 0) * p[0] +
      (u.output_tokens ?? 0) * p[1] +
      (u.cache_read_input_tokens ?? 0) * p[2] +
      (u.cache_creation_input_tokens ?? 0) * p[3]) /
    1e6
  );
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** server-side refusal fallback: Opus / Sonnet 5.5 only, not Haiku */
const SERVER_FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);
/** CASPA's static $serverFallback: once the API says it does not take `fallbacks`, stop sending it */
let serverFallback = true;

type Cost = { usd: number };
/** b2ispoc_ptplRequest: one Messages API request → [decoded reply, model]; retries 429 / 408 / 409 / 5xx / network
 *  (4 tries, 2-4-8 s or retry-after); 401 / 403 = key refused. Same body as CASPA: cached system prompt, structured
 *  output (output_config json_schema) at effort medium, max_tokens 16000, server-side fallback for Opus / Sonnet. */
const request = async (client: Anthropic, model: string, userText: string, cost: Cost): Promise<[unknown, string]> => {
  const schema = JSON.parse(PTPL_SCHEMA_JSON) as Record<string, unknown>;
  for (let attempt = 0; attempt < 4; attempt++) {
    const withFallback = serverFallback && SERVER_FALLBACK_MODELS.has(model);
    const params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming = {
      model,
      max_tokens: 16000,
      system: [{ type: "text", text: PTPL_SYSTEM, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: [{ type: "text", text: userText }] }],
      output_config: { effort: "medium", format: { type: "json_schema", schema } },
      ...(withFallback ? { fallbacks: "default" as const, betas: ["server-side-fallback-2026-07-01"] } : {}),
    };
    let resp: Anthropic.Beta.Messages.BetaMessage;
    try {
      resp = await client.beta.messages.create(params);
    } catch (e) {
      if (!(e instanceof Anthropic.APIError)) throw new PersonalMailError(`network error: ${(e as Error)?.message ?? "unknown"}`);
      const code = e.status ?? 0;
      const msg = e.apiMessage ?? "";
      if (code === 400 && withFallback && /fallback/i.test(msg)) {
        serverFallback = false;
        attempt--;
        continue;
      }
      if (code === 401 || code === 403) throw new PersonalMailError("Claude refused the key - check your Claude key", "key_refused");
      const network = e instanceof Anthropic.APIConnectionError;
      if (network || code === 429 || code === 408 || code === 409 || code >= 500) {
        if (attempt === 3)
          throw new PersonalMailError(network ? `network error: ${e.message}` : `HTTP ${code}${msg !== "" ? `: ${msg}` : ""}`);
        let wait = Math.min(20, 2 * 2 ** attempt);
        const ra = /^\s*(\d+)/.exec(e.headers?.get("retry-after") ?? "");
        if (ra) wait = Math.min(30, Math.max(1, parseInt(ra[1] ?? "1", 10)));
        await sleep(wait * 1000);
        continue;
      }
      throw new PersonalMailError(`HTTP ${code}${msg !== "" ? `: ${msg}` : ""}`);
    }
    const usedModel = resp.model || model;
    cost.usd += costOf(usedModel, resp.usage as Usage);
    const stop = resp.stop_reason ?? "";
    if (stop === "refusal") throw new PersonalMailError("the model declined");
    if (stop === "max_tokens") throw new PersonalMailError("reply cut off at max_tokens");
    for (const blk of resp.content) {
      if (blk.type === "text") {
        let data: unknown = null;
        try {
          data = JSON.parse(blk.text);
        } catch {
          data = null;
        }
        if (!data || typeof data !== "object") throw new PersonalMailError("reply was not valid JSON");
        return [data, usedModel];
      }
    }
    throw new PersonalMailError(`no text in the reply (stop_reason ${stop})`);
  }
  throw new PersonalMailError("no reply");
};
/** b2ispoc_ptplGenerate (email_llm.Writer.generate): the writer model, then its fallback model */
const generate = async (client: Anthropic, userText: string, cost: Cost, first: string): Promise<[unknown, string]> => {
  let last: PersonalMailError | null = null;
  const fb = PTPL_MODELS[first]?.fallback ?? PTPL_FALLBACK;
  for (const model of [...new Set([first, fb].filter((m) => m !== ""))]) {
    try {
      return await request(client, model, userText, cost);
    } catch (e) {
      if (!(e instanceof PersonalMailError) || e.code === "key_refused") throw e;
      last = e;
    }
  }
  throw last ?? new PersonalMailError("no reply");
};
/** b2ispoc_ptplWrite (email_writer.generate_one): write, check, regenerate once with the specific fixes; keeps the better draft */
const write = async (client: Anthropic, ctx: Ctx, cost: Cost, pick: string) => {
  let base = `Write the 6-email sequence for this SPOC.\n\nDATA:\n${ctx.data_text}`;
  const pr = ctx.prior;
  if (pr.subjects.length || pr.openers.length)
    base +=
      "\n\nTHIS CLIENT HAS ALREADY BEEN MAILED. This new sequence must read clearly DIFFERENT: use different client facts, different programmes or themes from DATA, " +
      `a different mapping angle and different wording. Do NOT reuse or lightly rephrase any subject or opening below.\nSubjects already used:\n- ${pr.subjects.join("\n- ")}` +
      `\nOpenings already used:\n- ${pr.openers.join("\n- ")}`;
  let data: unknown = null;
  let ev: Ev | null = null;
  let err = "";
  let model = "";
  let attempts = 0;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let text = base;
    if (ev !== null)
      text +=
        `\n\nA previous draft of this sequence failed these checks:\n- ${ev.problems.join("\n- ")}` +
        "\n\nRewrite the whole sequence fixing every item above while keeping everything else that was right. " +
        `Previous draft (for reference only):\n${JSON.stringify(data)}`;
    let got: unknown;
    try {
      [got, model] = await generate(client, text, cost, pick);
    } catch (e) {
      if (!(e instanceof PersonalMailError) || e.code === "key_refused") throw e;
      err = e.message;
      continue;
    }
    attempts = attempt;
    const cand = evaluate(got, ctx);
    const better =
      ev === null ||
      (!!ev.structural.length !== !!cand.structural.length ? !cand.structural.length : cand.problems.length <= ev.problems.length);
    if (better) {
      data = got;
      ev = cand;
    }
    if (cand.ok) break;
  }
  return { data, ev, err, model, attempts };
};

// ── one SPOC (b2ispoc_handlePtplGenerate, L9812–9960) ────────────────────────

type Loaded = { skip: string } | { sp: Sp; view: View; ctx: Ctx; progs: Prog[]; hasData: boolean };

/** read the SPOC + client and build the profile, the DATA text and the prior mails (CASPA L9826–9877) */
const load = async (tenantId: string, spocId: string): Promise<Loaded> => {
  const spoc = await prisma.clientSpoc.findFirst({
    where: { id: spocId, tenantId },
    select: {
      firstName: true,
      lastName: true,
      designation: true,
      email: true,
      serviceLine: { select: { name: true, code: true } },
      client: {
        select: {
          id: true,
          name: true,
          company: { select: { category: { select: { label: true } } } },
          csr: { select: { caspaCsrCategory: true, skillingPrograms: true } },
          locations: {
            where: { isActive: true },
            orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
            take: 1,
            select: { state: true, district: true },
          },
          csrFinancials: { select: { fy: true, obligationRs: true, budgetRs: true, spentRs: true, unspentRs: true } },
          csrPrograms: {
            select: {
              fy: true,
              name: true,
              sectorText: true,
              sectors: { select: { sector: { select: { label: true } } } },
              locationNote: true,
              locations: { select: { state: true, district: true } },
              budgetRs: true,
              beneficiaries: true,
              sdgs: true,
              agency: { select: { name: true } },
            },
          },
        },
      },
    },
  });
  if (!spoc) return { skip: "SPOC not found or not in your scope" };
  const c = spoc.client;
  const txt = (v: unknown) => S(decode(S(v)));
  const cat = txt(c.company?.category?.label) !== "" ? txt(c.company?.category?.label) : txt(c.csr?.caspaCsrCategory);
  const loc = c.locations[0];
  const sp: Sp = {
    spoc_name: txt(`${spoc.firstName} ${spoc.lastName ?? ""}`),
    designation: txt(spoc.designation),
    email: txt(spoc.email),
    client_name: txt(c.name),
    category: cat,
    dep_category: cat, // CASPA dep_category: no sift column; CASPA itself falls back to the category when it is blank
    state: txt(loc?.state),
    district: txt(loc?.district),
  };
  // CASPA category_1 (the SPOC's service line) must be CSR
  const code = S(spoc.serviceLine?.code);
  const lineName = S(spoc.serviceLine?.name);
  if (code.toUpperCase() !== PTPL_CATEGORY && lineName.toUpperCase() !== PTPL_CATEGORY) {
    const line = lineName !== "" ? lineName : code;
    return { skip: `Not a CSR SPOC (${line !== "" ? line : "no service line"}) - personalised emails are for CSR only` };
  }
  if (sp.spoc_name === "") return { skip: "No SPOC name" };

  const fin = financials(c.csrFinancials);
  // skilling_programs as CASPA saved it, then the programmes sift read from reports (same entry shape); a name + FY
  // already in the JSON is not repeated
  const fromJson = jsonOf(c.csr?.skillingPrograms ?? null, true) as unknown[];
  const keyOf = (name: unknown, fy: unknown) => `${S(name).toLowerCase().replace(/[^a-z0-9]+/g, "")}|${fyLabel(fy)}`;
  const known = new Set(fromJson.filter(isObj).map((e) => keyOf(e.program ?? e.program_name ?? e.name, e.fy)));
  const fromRows: Obj[] = [];
  for (const p of c.csrPrograms) {
    if (known.has(keyOf(p.name, p.fy))) continue;
    const sectors = p.sectors.map((s) => s.sector.label).join(", ");
    const places = p.locations.map((l) => [S(l.district), S(l.state)].filter((x) => x !== "").join(", ")).filter((x) => x !== "");
    fromRows.push({
      program: p.name,
      fy: p.fy,
      dev_sector: S(p.sectorText) !== "" ? p.sectorText : sectors,
      locations: S(p.locationNote) !== "" ? p.locationNote : places.join("; "),
      budget: p.budgetRs === null ? "" : String(p.budgetRs),
      beneficiaries: p.beneficiaries ?? "",
      sdg: p.sdgs.join(", "),
      implementor: p.agency?.name ?? "",
    });
  }
  const progs = programs([...fromJson, ...fromRows]);
  const districts = districtSpend();
  const view = profile(sp, fin, progs, districts);
  const ctx: Ctx = {
    spoc_name: view.spoc.name,
    client_names: [sp.client_name],
    is_cpsu: view.client.is_cpsu,
    data_text: dataJson(view),
    has_table_data: !!(progs.length || districts.length),
    prior: await prior(tenantId, c.id),
  };
  return { sp, view, ctx, progs, hasData: !!(fin.length || progs.length) };
};

/** the profile + data text only, no AI call — for checks and tests */
export async function buildPersonalMailContext(
  tenantId: string,
  spocId: string,
): Promise<{ view: unknown; dataText: string; hasData: boolean } | { skip: string }> {
  const l = await load(tenantId, spocId);
  if ("skip" in l) return { skip: l.skip };
  return { view: l.view, dataText: l.ctx.data_text, hasData: l.hasData };
}

export type PersonalMailResult =
  | {
      ok: true;
      stages: { stage: "FRESH" | "FU1" | "FU2" | "FU3" | "FU4" | "FU5"; subject: string; body: string }[];
      angle: string | null;
      flags: string[];
      model: string;
      costUsd: number;
      attempts: number;
    }
  | { ok: false; skipped: true; why: string; costUsd: number };

/** CASPA ?api=ptpl_generate for ONE SPOC: a main mail + 5 follow-ups, written with the person's own Claude key.
 *  Throws PersonalMailError for an unknown model, no key, or a key Claude refused (CASPA answered those 400 / 403 / 502);
 *  every other way it cannot write the mails comes back as { ok: false, skipped: true, why }. Nothing is saved. */
export async function writePersonalMails(opts: {
  tenantId: string;
  spocId: string;
  apiKey: string;
  model?: string;
  allowMissing?: boolean;
}): Promise<PersonalMailResult> {
  const pick = opts.model ?? PTPL_DEFAULT_MODEL;
  if (!PTPL_MODELS[pick]) throw new PersonalMailError("Unknown model", "bad_model");
  const apiKey = (opts.apiKey ?? "").trim();
  if (apiKey === "") throw new PersonalMailError("Add your own Claude key first - templates are written with each user's own key.", "no_key");

  const l = await load(opts.tenantId, opts.spocId);
  if ("skip" in l) return { ok: false, skipped: true, why: l.skip, costUsd: 0 };
  const { sp, view, ctx, progs } = l;
  // allowMissing = the user chose "Continue" in the popup
  if (!l.hasData && !opts.allowMissing)
    return {
      ok: false,
      skipped: true,
      why: "No CSR programmes or figures for this client - run CSR Programs & Figures for it first",
      costUsd: 0,
    };

  const client = new Anthropic({ apiKey, timeout: 280_000, maxRetries: 0 });
  const cost: Cost = { usd: 0 };
  const { data, ev, err, model, attempts } = await write(client, ctx, cost, pick);
  if (data === null || ev === null || ev.structural.length) {
    const detail = err !== "" ? err : ev ? ev.problems.join("; ") : "";
    logger.warn(`personalMail SPOC ${opts.spocId}: ${detail}`);
    const why = err !== "" ? `Claude error: ${err}` : `the reply could not be used (${ev ? ev.problems.join("; ") : ""})`;
    return { ok: false, skipped: true, why: cut(`The emails could not be written - ${why}`, 400), costUsd: round(cost.usd, 4) };
  }

  const d = data as Obj;
  const at = (e: Obj) => PTPL_STEPS.findIndex((s) => s === stepOf(e));
  const emails = (asList(d.emails) as Obj[]).slice().sort((a, b) => at(a) - at(b));
  const stages: { stage: Stage; subject: string; body: string }[] = [];
  emails.forEach((e, i) => {
    const paras: string[] = [];
    const tbl = tableHtml(e);
    const list = asList(e.paragraphs)
      .map((p) => S(p))
      .filter((p) => p !== "");
    list.forEach((p, pi) => {
      if (tbl !== "" && list.length > 1 && pi === list.length - 1) paras.push(tbl); // table before the closing ask
      paras.push(`<p>${esc(p)}</p>`);
    });
    if (tbl !== "" && list.length <= 1) paras.push(tbl);
    const stage = STAGES[i];
    if (stage) stages.push({ stage, subject: S(e.subject), body: paras.join("\n") }); // no greeting, no signature
  });

  const flags: string[] = [];
  if (!progs.length) flags.push("no programmes - written without programmes");
  if (!view.csr_financials_latest_first.length) flags.push("no CSR figures - written without figures");
  const note = emailNote(sp.email);
  if (note !== "") flags.push(`email: ${note}`);
  if (!ev.ok) flags.push(`guardrails: ${cut(ev.problems.join("; "), 400)}`);
  const angle = S(d.angle);

  return { ok: true, stages, angle: angle !== "" ? angle : null, flags, model, costUsd: round(cost.usd, 4), attempts };
}
