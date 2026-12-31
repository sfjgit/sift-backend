// File: factPack.ts
// Path: src/services/ai/kaas/factPack.ts
//
// Everything Claude is told about one SPOC for the KaaS mails, and what the checks need to judge the reply. Ported from
// CASPA view_spoc_kaas_dashboard.php L4709-4752 (words) and L5174-5440 (training rows, tracks, names that must never
// appear, persona, decision influence, kaas_factPack).
//
// CASPA columns → sift:
//   tbl_client_attachments.tech_attach   the client's TECH_STACK document (S3), read by techStack.ts
//   tbl_csr.training_execution           ClientCsr.trainingPrograms (same JSON)
//   industry                             ClientCompany.industry

import prisma from "@/utils/prisma/client";
import logger from "@/utils/logger";
import { readFromS3 } from "@/lib/s3";
import { DocError } from "@/services/campaignDoc.service";
import { KAAS } from "./config";
import { displayName, doNotName, FINANCE, FINANCE_RE } from "./ownRules";
import { reEsc } from "./text";
import { parseTech, type Tech, type TechItem } from "./techStack";

const wordSet = (s: string) => new Set(s.split(/\s+/));
const STOP = wordSet(
  "a admin administration advanced an and associate based basic basics beginner bootcamp certification certified classroom cloud corporate course developer development engineer engineering essentials expert for foundation foundations fundamentals hands hot hybrid in india intermediate intro introduction lab labs level management masterclass of on online or overview path platform professional program programme service services the to tour track training use using with workshop",
);
const GENERIC = wordSet(
  "ai amazon analytics business center centre cloud data engineering enterprise google identity intelligence management microsoft network networks platform platforms security service services software solutions suite system systems web",
);
const tokens = (s: string) => new Set((s.toLowerCase().match(/[a-z0-9][a-z0-9+#.]*/g) ?? []).filter((t) => t.length > 1 && !STOP.has(t)));

// ── the inputs
export type Row = { name: string; technology: string; location: string; trainer: string; vendor: string };
export const trainingRows = (raw: unknown): Row[] =>
  (Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : []).flatMap((r: unknown) => {
    if (!r || typeof r !== "object") return [];
    const g = (k: string) => {
      const v = (r as Record<string, unknown>)[k];
      return typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
    };
    const name = g("training_name");
    const technology = g("technology") || name;
    return technology ? [{ name, technology, location: g("location"), trainer: g("trainer"), vendor: g("vendor") }] : [];
  });

/** ok | missing | "unreadable: why" (CASPA's words for the pop-up) */
export type TechState = { state: string; tech: Tech | null };
const read = new Map<string, Tech>(); // a stored file never changes: a new upload gets a new key
export const techState = async (fileKey: string | null | undefined): Promise<TechState> => {
  if (!fileKey) return { state: "missing", tech: null };
  let tech = read.get(fileKey);
  if (!tech) {
    let buf: Buffer;
    try {
      buf = await readFromS3(fileKey);
    } catch (e) {
      logger.warn(`Tech Stack ${fileKey}: ${(e as Error).message}`);
      return { state: "unreadable: download failed", tech: null };
    }
    try {
      tech = parseTech(buf);
    } catch (e) {
      return { state: `unreadable: ${e instanceof DocError ? e.message : "the Word file could not be read"}`, tech: null };
    }
    if (read.size >= 200) read.delete(read.keys().next().value!);
    read.set(fileKey, tech);
  }
  return { state: "ok", tech };
};
/** client → its newest Tech Stack file */
export const techFiles = async (clientIds: string[]): Promise<Map<string, string>> => {
  const docs = await prisma.clientDocument.findMany({
    where: { clientId: { in: clientIds }, type: { code: "TECH_STACK" } },
    orderBy: [{ fy: "desc" }, { updatedAt: "desc" }],
    select: { clientId: true, fileKey: true },
  });
  const out = new Map<string, string>();
  for (const d of docs) if (!out.has(d.clientId)) out.set(d.clientId, d.fileKey);
  return out;
};

// ── training rows → what we can offer
export type Track = {
  technology: string;
  example_program_titles?: string[];
  program_options_available: number;
  delivery_modes?: string[];
  cities?: string[];
  certification_track_available?: true;
  hands_on_labs?: true;
  corporate_format_available?: true;
  tech_stack_evidence: string[] | string;
};
const MODES: Record<string, string> = {
  online: "Online", virtual: "Online", "live online": "Online", classroom: "Classroom", hybrid: "Hybrid", "self-paced": "Self-paced",
  "self paced": "Self-paced", "on-site": "On-site", onsite: "On-site", "in-person": "Classroom", "instructor-led": "Instructor-led",
};
const CITIES = [
  "Bengaluru", "Bangalore", "Hyderabad", "Chennai", "Mumbai", "Pune", "Gurugram", "Gurgaon", "Noida", "Delhi", "Kolkata", "Ahmedabad", "Kochi",
  "Jaipur", "Coimbatore", "India",
];
/** one track per technology (never the vendor or trainer), the best match with the Tech Stack first, 8 at most */
export const tracksOf = (rows: Row[], techItems: TechItem[]): Track[] => {
  const groups = new Map<string, Row[]>();
  for (const r of rows) groups.set(r.technology.toLowerCase(), [...(groups.get(r.technology.toLowerCase()) ?? []), r]);
  const scored = [...groups.values()].map((ps) => {
    const technology = ps[0]!.technology;
    const titles = new Set<string>();
    const modes = new Set<string>();
    const cities = new Set<string>();
    for (const p of ps) {
      const here: string[] = [];
      for (const x of p.location.split(/[;,/|]/).map((s) => s.trim()).filter(Boolean)) {
        const mode = MODES[x.toLowerCase()];
        if (mode) modes.add(mode);
        else {
          cities.add(x);
          here.push(x);
        }
      }
      let t = (p.name || technology).replace(/\s+[—–-]\s+.*\btour$/i, "");
      for (const c of [...here, ...CITIES]) t = t.replace(new RegExp(`\\s+(in|at|-|—)\\s+${reEsc(c)}\\b`, "gi"), "");
      titles.add(t.trim());
    }
    const text = `${technology} ${[...titles].join(" ")}`.toLowerCase();
    const words = tokens(text);
    let score = ps.length * 0.1;
    const hits: string[] = [];
    for (const x of techItems) {
      const exact = new RegExp(`(?<![a-z0-9])${reEsc(x.product.toLowerCase())}(?![a-z0-9])`).test(text);
      const s = exact ? 5 : 3 * [...tokens(x.product)].filter((t) => !GENERIC.has(t) && words.has(t)).length;
      if (!s) continue;
      score += s * (x.basis.includes("confirmed") ? 1 : 0.7);
      hits.push(`${x.product} (${x.basis})`);
    }
    const all = [...titles].join(" ").toLowerCase();
    const list = [...titles].filter(Boolean).slice(0, 4);
    const track: Track = {
      technology,
      ...(list.length && { example_program_titles: list }),
      program_options_available: ps.length,
      ...(modes.size && { delivery_modes: [...modes] }),
      ...(cities.size && { cities: [...cities].slice(0, 8) }),
      ...(all.includes("certif") && { certification_track_available: true as const }),
      ...(/hands.?on|\blabs?\b/.test(all) && { hands_on_labs: true as const }),
      ...(all.includes("corporate") && { corporate_format_available: true as const }),
      tech_stack_evidence: hits.length
        ? hits.slice(0, 4)
        : "not in the verified technology stack - present it as a relevant capability area, not as something the client uses",
    };
    return { score, track };
  });
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((x) => x.track);
};

const normName = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\b(private|pvt|limited|ltd|llp|inc|corp|corporation|india|solutions|services|the)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
/** the same company in another spelling */
const sameName = (a: string, b: string) => a !== "" && b !== "" && (a.includes(b) || b.includes(a));

const PLAIN = wordSet(
  "learning training trainings trainer trainers academy institute solutions solution technologies technology services service consulting consultants group labs lab education edu systems system center centre online global india private limited ltd pvt llp inc team internal inhouse house self faculty vendor partner partners none other others corporate department dept school university college company the and of for professional professionals skills skill development management digital software it hr l&d ld na n/a nil tbd unknown expert experts mentor coach in by at on to & own staff",
);
/** vendor / trainer names from the training rows that must never appear in a mail. Not the client's own name (often in
 *  the vendor field), a technology or awarding body, or a name made only of ordinary words ("Learning", "Training"). */
export const forbiddenNames = (rows: Row[], tracks: Track[], techItems: TechItem[], clientName: string): string[] => {
  const client = normName(clientName);
  const allowed = [
    clientName, ...tracks.map((t) => t.technology), ...KAAS.atp.map((a) => a[0]), "Amazon Web Services", ...KAAS.facts.reference_clients_india,
    ...techItems.map((x) => x.product),
  ]
    .join(" ")
    .toLowerCase();
  const names = new Set<string>();
  for (const raw of rows.flatMap((r) => [r.vendor, r.trainer])) {
    const s = raw.replace(/\blinkedin\b/gi, " ").split(/[\w.+-]+@|\+?\d/)[0]!;
    for (const part of [s.replace(/\(.*?\)/g, ""), ...[...s.matchAll(/\((.*?)\)/g)].map((m) => m[1]!)]) {
      const nm = part.replace(/\s+/g, " ").replace(/^[ ,;-]+|[ ,;-]+$/g, "");
      if (nm.length < 4 || allowed.includes(nm.toLowerCase())) continue;
      const nn = normName(nm);
      if (sameName(client, nn)) continue;
      const own = new Set(client.split(" "));
      if (client && nn && nn.split(" ").every((w) => own.has(w))) continue; // "Jindal Power" for "Jindal Steel & Power"
      if ((nm.toLowerCase().match(/[a-z&/]+/g) ?? []).every((w) => PLAIN.has(w))) continue;
      const tok = [...tokens(nm)];
      if (tok.length === 1 && tok[0]!.length >= 4 && allowed.includes(tok[0]!)) continue;
      names.add(nm);
    }
  }
  return [...names];
};

/** how much say the SPOC likely has in training decisions, from the designation */
const decisionInfluence = (designation: string): string => {
  const t = designation.trim().toLowerCase();
  if (!t) return "unknown - keep the ask light and offer to reach the right person";
  if (/\bchief\b|\bc[a-z]o\b|president|\b(s|a|e)?vp\b|managing director|executive director|whole[- ]?time director|founder|\bowner\b|\bceo\b/.test(t))
    return "decision maker - sets priorities and approves budgets; ask for a short call on priorities, not for details";
  if (/\bhead\b|\bhod\b|director|general manager|\bgm\b|\bdgm\b|\bagm\b/.test(t))
    return "senior influencer - shapes and recommends training for a function; offer an outline they can take to their leadership";
  if (/manager|\blead\b|principal|architect|specialist|partner/.test(t))
    return "evaluator - assesses options and recommends; offer concrete programme outlines and practical delivery details";
  return "contributor - may not decide on training; ask whether this is relevant to them or who leads training decisions";
};
const personaOf = (text: string) => KAAS.persona_rules.find(([, re]) => new RegExp(re, "i").test(text))?.[0] ?? (FINANCE_RE.test(text) ? "finance" : "other");

// ── the pack
export type KaasSpoc = {
  name: string;
  designation: string;
  department: string;
  client: { id: string; name: string; industry: string };
};
export type FactPack = {
  /** the only source of truth for the writer, as sent */
  json: string;
  /** what may anchor a subject line: technologies, tracks, programme titles */
  anchors: string[];
  designation: string;
  forbidden: string[];
  /** the client's name as we have it */
  client: string;
  persona: string;
  /** technologies the report calls old or unconfirmed: never named */
  weak: string[];
  /** technologies confirmed in use / all others */
  sure: string[];
  unsure: string[];
  /** the client is one of our own reference clients */
  existing: boolean;
  notes: string[];
};
export const factPack = (sp: KaasSpoc, { state, tech }: TechState, rows: Row[]): FactPack => {
  const techItems = tech ? [...tech.byCat.values()].flat() : [];
  const tracks = tracksOf(rows, techItems);
  const { facts, atp } = KAAS;
  const trained = tokens([...tracks.flatMap((t) => [t.technology, ...(t.example_program_titles ?? [])]), ...facts.core_tracks, ...atp.map((a) => a[1])].join(" "));
  const client = normName(sp.client.name);
  const refs = facts.reference_clients_india.filter((c) => !sameName(client, normName(c)));
  const existing = refs.length < facts.reference_clients_india.length;
  const persona = personaOf(`${sp.designation} ${sp.department}`);
  const p = KAAS.personas[persona] ?? FINANCE;
  const weak = doNotName(tech?.weak ?? [], [...techItems.map((x) => x.product), ...tracks.flatMap((t) => [t.technology, ...(t.example_program_titles ?? [])])]);
  const sure = techItems.filter((x) => /^(confirmed in use|production)/i.test(x.basis)).map((x) => x.product);

  let techView: unknown = "NOT AVAILABLE - describe needs only via the training tracks";
  if (tech)
    techView = {
      verified_by_category: Object.fromEntries([...tech.byCat].map(([c, list]) => [c, list.map(({ product, basis }) => ({ product, basis }))])),
      excluded_count: tech.excluded,
      ...(weak.length && { do_not_name: weak }),
      research_status: tech.research,
      ...((tech.format !== "structured" || techItems.length < 3) &&
        tech.text && {
          report_layout:
            tech.format === "structured"
              ? "standard layout, but only a few technologies were picked out of it - report_text has the whole report"
              : "not the standard table layout - verified_by_category (if any) was picked out of it automatically",
          report_text: tech.text,
          how_to_read:
            "Read report_text yourself for the client's technologies. Use only technologies it names for this client. " +
            "Treat each as publicly documented or a hiring signal unless the text says it is confirmed in use. Ignore anything it marks as " +
            "not verified, a research gap or a question, and ignore its source links. Never name the training institutes, vendors or " +
            "trainers it mentions.",
        }),
    };
  const pack = {
    spoc: {
      name: sp.name,
      first_name: sp.name.replace(/^(dr|mr|mrs|ms|miss|prof|shri|smt)\.?\s+/i, "").split(/\s+/)[0] ?? "",
      designation: sp.designation,
      department: sp.department,
      decision_influence: decisionInfluence(sp.designation),
    },
    client: { name: displayName(sp.client.name), industry: sp.client.industry },
    relationship_with_client: existing
      ? "EXISTING client - they are one of our reference clients. Do NOT say this is a first approach or that we have no history with them; do not list them among the reference clients."
      : "unknown",
    persona: { type: persona, label: p.label, message_focus: p.focus, call_to_action: p.cta },
    service_line: "KaaS (Knowledge as a Service)",
    technology_stack: techView,
    training_tracks: tracks,
    client_tech_without_training: techItems
      .filter((x) => x.product && ![...tokens(x.product)].some((t) => trained.has(t)))
      .slice(0, 10)
      .map((x) => x.product),
    our_company_facts: {
      ...facts,
      reference_clients_india: refs,
      certifications_we_prepare_for: atp.map(([awarding_body, examples]) => ({ awarding_body, examples })),
      exam_support: KAAS.exam,
    },
  };
  return {
    json: JSON.stringify(pack),
    anchors: [...techItems.map((x) => x.product), ...tracks.flatMap((t) => [t.technology, ...(t.example_program_titles ?? [])])],
    designation: sp.designation,
    forbidden: forbiddenNames(rows, tracks, techItems, sp.client.name),
    client: sp.client.name,
    persona,
    weak,
    sure,
    // "SAP" alone is fine when "SAP S/4HANA" is confirmed
    unsure: techItems.map((x) => x.product).filter((n) => !sure.some((s) => new RegExp(`(?<![a-z0-9])${reEsc(n)}(?![a-z0-9])`, "i").test(s))),
    existing,
    notes: [
      ...(state === "ok" ? [] : [`Tech Stack ${state === "missing" ? "missing" : "not readable"}`]),
      ...(rows.length ? [] : ["Training Programs missing"]),
    ],
  };
};
