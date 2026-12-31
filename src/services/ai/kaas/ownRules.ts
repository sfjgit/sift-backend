// File: ownRules.ts
// Path: src/services/ai/kaas/ownRules.ts
//
// Our own rules on top of CASPA's (config.ts stays CASPA's, word for word). Added after reading the first real mails
// (user, 31 Dec 2026): certificates that don't match their row, old or unconfirmed technologies written as facts, server
// topics for a finance head, mails too short, client names in capitals.

import { reEsc, words } from "./text";

/** added after CASPA's prompt */
export const OWN_RULES = `

ADDITIONAL RULES (they win over anything above):
- Certification column: the exam must teach the skill in that same row. A row about SAP, Workday, Salesforce, Kafka,
  Java or mainframe has NO matching certification on our list: leave its cell empty (""). Never put PMI, PRINCE2 or
  ITIL beside a software product; they fit only project, planning, delivery, governance, leadership or IT service rows.
  Never pair one cloud vendor's product with another vendor's exam. In every table at least one row should have a
  certification that truly fits, so include a data, cloud, AI, security or project row where the client's facts allow it.
- technology_stack.do_not_name lists technologies the report calls old or unconfirmed. Never name them, or their
  maker, anywhere in the emails, even if report_text mentions them.
- Say "your teams use", "already use", "rely on" or "every day" only for a technology whose basis is "confirmed in use" or
  "production / internal". For any other basis write "appears to", "may" or "if your teams work with".
- Write the client's name exactly as in client.name. Never write it in capitals and never add "Private Limited" or "Ltd".
- LENGTH, the most common mistake: aim for 180 words in EVERY email, follow-ups 4 and 5 included. That needs four
  paragraphs of 3 sentences each (the last may have 2) plus the table. Two-sentence paragraphs make the email too short.
- persona.type "finance": the reader leads finance, not IT. Write about finance and business skills only. No table row
  and no paragraph on servers, Linux, Ansible, DevOps, coding, testing or cloud infrastructure, even when the client's
  stack is full of them.`;

// ── finance readers: CASPA has no such persona (a CFO became "Other")
export const FINANCE = {
  label: "Finance Leader",
  focus:
    "Skills for finance and business teams: reporting and dashboards (Excel, Power BI, SQL), data quality, using the client's finance and ledger systems with confidence, " +
    "risk, controls and compliance awareness, practical AI for reporting work, planning and governance of programmes. Speak of accuracy, faster month-end and clear reports. Never promise savings or figures.",
  cta: "A light question on which finance or reporting skill matters most this year, or who looks after training for the finance teams.",
};
/** asked only when none of CASPA's personas fits, so nobody else's changes */
export const FINANCE_RE = /\bcfo\b|financ|\baccount(s|ing|ant)\b|treasur|\baudit|\btax(ation)?\b|controller/i;
export const TOO_TECHNICAL =
  /\b(linux|unix|red hat|rhel|ansible|puppet|terraform|cloudformation|infrastructure as code|iac|devops|kubernetes|containers?|docker|openshift|java|spring boot|microservices?|angular|react|selenium|playwright|cypress|test automation|software testing|qa engineers?|servers?|sys(tem)? admin\w*|langchain|rag)\b/i;

// ── certificates: which rows each exam fits
const any = (...p: string[]) => new RegExp(`(?<![a-z])(${p.join("|")})`, "i");
const PROJECT = any("projects?\\b", "programmes?\\b", "programs?\\b", "planning", "schedul", "deliver", "governance", "leader", "team management", "pmo\\b", "pmi", "prince2");
const FITS: [RegExp, RegExp][] = [
  [/power bi/i, any("power bi", "bi\\b", "analy", "report", "dashboard", "excel", "insight", "visuali", "sql\\b", "data (quality|preparation|literacy|skills|foundations)")],
  [/ai (fundamentals|practitioner)|certified ai/i, any("ai\\b", "gen ?ai", "generative", "machine learning", "ml\\b", "llm", "agent", "openai", "copilot", "chatgpt", "prompt")],
  [/network engineer/i, any("network", "vpn", "firewall", "cloud", "azure")],
  [/security|cysa|cyber/i, any("secur", "cyber", "iam\\b", "identity", "access (management|control)", "threat", "firewall", "privileged", "vulnerab", "soc\\b", "data protection", "zero trust", "vpn")],
  [/linux\+/i, any("linux", "red hat", "rhel", "unix", "ansible", "server", "infrastructure")],
  [/oracle (database|e-business)|\bebs\b/i, any("oracle", "sql\\b")],
  [/cloud|azure|\baws\b|amazon/i, any("cloud", "aws\\b", "amazon", "azure", "oci\\b", "gcp\\b", "terraform", "devops", "infrastructure", "kubernetes", "container", "backup", "disaster")],
  [/pmi-?\s?rmp|\brmp\b/i, any("risk", "safety", "complian", "control", "governance", "ethic")],
  [/pmi-?\s?acp|\bacp\b|agile/i, any("agile", "scrum")],
  [/\bpba\b/i, any("business analy", "requirement")],
  [/pmp|capm|prince2|\bmsp\b|managing successful|p3o/i, PROJECT],
  [/itil/i, any("service", "it support", "itsm", "help ?desk", "incident", "process (control|management)", "operations")],
];
/** products our project / service exams say nothing about */
const PRODUCT = /\b(sap|s\/4 ?hana|workday|salesforce|oracle|dynamics|kafka|databricks|bigquery|snowflake|java|cobol|mainframe)\b/i;
const DATA_ENGINEERING = /data engineer|bigquery|databricks|kafka|lakehouse|teradata|snowflake|pipeline|pandas|numpy/i;
const VENDORS: [RegExp, RegExp][] = [
  [/\b(aws|amazon)\b/i, /\b(aws|amazon)\b/i],
  [/\bazure\b/i, /\bazure\b/i],
  [/\boracle cloud/i, /\boracle\b|\boci\b/i],
  [/^$/, /\b(google|gcp|bigquery)\b/i],
];
export const certFits = (cert: string, area: string): boolean => {
  const fits = FITS.filter(([c]) => c.test(cert));
  if (fits.length && !fits[0]![1].test(area)) return false;
  if (/pmp|capm|pmi|prince2|\bmsp\b|managing successful|p3o|itil/i.test(cert) && PRODUCT.test(area)) return false;
  if (/power bi/i.test(cert) && DATA_ENGINEERING.test(area) && !/power bi|excel|report|dashboard/i.test(area)) return false;
  // the row names a cloud vendor and the exam is another vendor's
  const own = VENDORS.findIndex(([c]) => c.test(cert));
  const named = VENDORS.filter(([, a]) => a.test(area));
  return own < 0 || !named.length || named.includes(VENDORS[own]!);
};
/** a certification cell with only what fits the row's own area and training */
export const fittingCerts = (cell: string, area: string): string =>
  cell
    .split(/\s*[,;]\s*/)
    .filter((c) => c && certFits(c, area))
    .join(", ");

// ── the client's name as a person would write it
const SUFFIX = /[\s,]+(private limited|pvt\.? ?ltd\.?|pvt\.? limited|limited|ltd\.?|llp|inc\.?)\s*$/i;
const ACRONYMS = new Set("SBI IBM ITC UPL ABB AU UCO IDBI IDFC ICICI LIC IOCL ONGC GAIL SAIL NALCO IFFCO ACC ITI AIG EY UBS USA UAE UK IT AI IGT II III IV".split(" "));
export const displayName = (name: string): string => {
  const n = name.trim().replace(/\s+/g, " ");
  const short = n.replace(SUFFIX, "").trim() || n;
  if (/[a-z]/.test(short)) return short;
  return short
    .split(" ")
    .map((w, i) => {
      const letters = w.replace(/[^A-Z]/g, "");
      if (ACRONYMS.has(letters) || !/[AEIOUY]/.test(letters) || /\d/.test(w)) return w;
      if (i && /^(AND|OF|FOR|THE)$/.test(w)) return w.toLowerCase();
      return w.replace(/[A-Z]+/g, (x) => x[0]! + x.slice(1).toLowerCase());
    })
    .join(" ");
};
export const tidyName = (text: string, name: string): string => {
  const full = name.trim().replace(/\s+/g, " ");
  const show = displayName(full);
  const short = full.replace(SUFFIX, "").trim();
  const out = text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${reEsc(full)}(?![\\p{L}\\p{N}])`, "giu"), () => show);
  return short && short !== show ? out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${reEsc(short)}(?![\\p{L}\\p{N}])`, "gu"), () => show) : out;
};

// ── technologies the report itself doubts
const MAKERS = /^(sap|oracle|salesforce|microsoft|ibm|servicenow|workday|cisco|vmware|adobe|snowflake|databricks|siemens)\b/i;
/** names that must not appear: the doubted technologies, and their maker when nothing else of that maker is known */
export const doNotName = (weak: string[], known: string[]): string[] => {
  const all = known.join(" | ").toLowerCase();
  const has = (s: string) => new RegExp(`(?<![a-z0-9])${reEsc(s.toLowerCase())}(?![a-z0-9])`).test(all);
  return [...new Set(weak.flatMap((w) => [w, MAKERS.exec(w)?.[1] ?? ""]).filter((w) => w.length >= 3 && !has(w)))];
};
const CLAIM =
  /\b(already|currently) (us|run|work|rel)(e|es|ing|s|y|ies|ning)?\b|\brel(y|ies) on\b|\bevery day\b|\bstrong use of\b|\b(teams?|staff|people|company|engineers) (use|uses|run|runs)\b/i;
const HEDGE = /\b(if|may|might|appears?|seems?|suggests?|likely|could|can|would|where|whether)\b/i;
/** technologies of which a paragraph says "you use it" although the report is not sure */
export const overclaimed = (text: string, unsure: string[], sure: string[]): string[] => {
  const names = (s: string, list: string[]) => list.filter((n) => new RegExp(`(?<![a-z0-9])${reEsc(n)}(?![a-z0-9])`, "i").test(s));
  return [
    ...new Set(
      text
        .split(/(?<=[.!?])\s+|\n/)
        .filter((s) => words(s) > 3 && CLAIM.test(s) && !HEDGE.test(s))
        .flatMap((s) => (names(s, sure).length ? [] : names(s, unsure))),
    ),
  ];
};
