// File: techStack.ts
// Path: src/services/ai/kaas/techStack.ts
//
// Reads a client's Tech Stack report (Word .docx) into its technologies, for the KaaS mails. Ported from CASPA
// view_spoc_kaas_dashboard.php:
//   docItems      the body in order: paragraphs + tables                     kaas_docxBody / chunkItems / htmlItems (L4805-4998)
//   parseTech     technologies by category, each with how sure we are of it  kaas_parseTech (L5012)
//   generic       the same from any other layout                             kaas_techGeneric (L5089)
//   reportText    the report as plain text, for a layout we can't pick apart  kaas_techText (L5162)
// No Word library: a .docx is a zip of XML, opened with the reader campaignDoc.service already has.

import { DocError, xmlText, zipEntry } from "@/services/campaignDoc.service";

export type Item = { p: string; style: string } | { rows: string[][] };
export type TechItem = { product: string; basis: string; score: number };
export type Tech = {
  byCat: Map<string, TechItem[]>;
  /** rows the report itself marks as not verified / historical */
  excluded: number;
  /** their names, plus the report's "unverified leads" */
  weak: string[];
  research: string;
  format: "structured" | "generic" | "text";
  text: string;
};

// ── a small tolerant reader for Word XML and embedded HTML
type Node = { name: string; attrs: Record<string, string>; kids: Node[]; text?: string };
const VOID = new Set(["br", "hr", "img", "meta", "link", "input", "col", "wbr"]);

const parseMarkup = (src: string, html = false): Node => {
  const root: Node = { name: "#root", attrs: {}, kids: [] };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<[?!][^>]*>|<(\/?)([A-Za-z][\w:.-]*)((?:"[^"]*"|'[^']*'|[^"'>])*)>|([^<]+|<)/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const top = stack[stack.length - 1]!;
    const raw = m[1] ?? m[5];
    if (raw !== undefined) {
      const text = m[1] !== undefined ? raw : xmlText(html ? raw.replace(/&nbsp;/gi, " ") : raw);
      top.kids.push({ name: "#text", attrs: {}, kids: [], text });
      continue;
    }
    if (!m[3]) continue;
    // names without their prefix: "Strict Open XML" files use other namespaces than the usual ones
    const name = html ? m[3].toLowerCase() : m[3].replace(/^.*:/, "");
    if (m[2]) {
      const at = stack.map((n) => n.name).lastIndexOf(name);
      if (at > 0) stack.length = at;
      continue;
    }
    const node: Node = { name, attrs: {}, kids: [] };
    for (const a of (m[4] ?? "").matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) node.attrs[a[1]!.replace(/^.*:/, "")] = xmlText(a[2] ?? a[3] ?? "");
    top.kids.push(node);
    if (/\/\s*$/.test(m[4] ?? "") || (html && VOID.has(name))) continue;
    if (html && (name === "script" || name === "style")) {
      const end = src.toLowerCase().indexOf(`</${name}`, re.lastIndex);
      re.lastIndex = end < 0 ? src.length : end;
    }
    stack.push(node);
  }
  return root;
};
/** first descendant with this name */
const find = (n: Node, name: string): Node | null => {
  for (const k of n.kids) {
    const hit = k.name === name ? k : find(k, name);
    if (hit) return hit;
  }
  return null;
};
const squash = (s: string) => s.replace(/[\s\u00a0]+/g, " ").trim();

// ── Word
/** the words of a paragraph (a text box is saved twice, as Choice + Fallback: read once); line breaks become brSep */
const paraText = (p: Node, brSep = " "): string => {
  let s = "";
  const walk = (n: Node) => {
    for (const k of n.kids) {
      if (k.name === "Fallback") continue;
      if (k.name === "t") s += k.kids.map((x) => x.text ?? "").join("");
      else if (k.name === "tab") s += " ";
      else if (k.name === "br" || k.name === "cr") s += "\x01";
      else if (k.name === "noBreakHyphen") s += "-";
      else walk(k);
    }
  };
  walk(p);
  return squash(s)
    .replace(/\s*\x01[\s\x01]*/g, brSep)
    .replace(/^[ ;\x01]+|[ ;\x01]+$/g, "");
};
/** a cell: one short item per paragraph is a list ("; "), else running text */
const cellText = (tc: Node): string => {
  const paras: string[] = [];
  const walk = (n: Node) => {
    for (const k of n.kids) {
      if (k.name === "Fallback") continue;
      if (k.name !== "p") walk(k);
      else {
        const t = paraText(k, "; ");
        if (t) paras.push(t);
      }
    }
  };
  walk(tc);
  return paras.join(paras.every((t) => t.length <= 60) ? "; " : " ");
};
/** rows / cells, also those wrapped in a content control */
const wrapped = (n: Node, name: string): Node[] =>
  n.kids.flatMap((k) => {
    if (k.name === name) return [k];
    if (k.name === "customXml") return k.kids.filter((x) => x.name === name);
    if (k.name === "sdt") return (k.kids.find((x) => x.name === "sdtContent")?.kids ?? []).filter((x) => x.name === name);
    return [];
  });

export const docItems = (buf: Buffer, depth = 0): Item[] => {
  const rels = (part: string) => {
    const x = zipEntry(buf, part);
    return x ? (find(parseMarkup(x.toString("utf8")), "Relationships")?.kids ?? []).filter((k) => k.name === "Relationship") : [];
  };
  // the main part is named in _rels/.rels: usually word/document.xml, but not always
  const main = rels("_rels/.rels").find((r) => /\/officeDocument$/i.test(r.attrs.Type ?? ""))?.attrs.Target?.replace(/^\//, "") || "word/document.xml";
  const xml = zipEntry(buf, main) ?? zipEntry(buf, "word/document.xml");
  if (!xml) throw new DocError("not a Word .docx file");
  const body = find(parseMarkup(xml.toString("utf8")), "body");
  const out: Item[] = [];
  if (!body) return out;
  const dir = main.includes("/") ? main.slice(0, main.lastIndexOf("/") + 1) : "";
  const links = new Map(rels(`${dir}_rels/${main.slice(dir.length)}.rels`).map((r) => [r.attrs.Id, r.attrs.Target ?? ""]));
  const walk = (n: Node) => {
    for (const k of n.kids) {
      if (k.name === "p") out.push({ p: paraText(k), style: k.kids.find((x) => x.name === "pPr")?.kids.find((x) => x.name === "pStyle")?.attrs.val ?? "" });
      else if (k.name === "tbl") out.push({ rows: wrapped(k, "tr").map((tr) => wrapped(tr, "tc").map(cellText)) });
      else if (["sdt", "sdtContent", "customXml", "ins", "moveTo", "smartTag"].includes(k.name)) walk(k);
      else if (k.name === "altChunk") {
        // content kept as an embedded web page or another Word file
        const target = links.get(k.attrs.id);
        const data = target ? zipEntry(buf, target.startsWith("/") ? target.slice(1) : dir + target) : null;
        if (data?.length) out.push(...chunkItems(data, depth));
      }
    }
  };
  walk(body);
  return out;
};

const chunkItems = (data: Buffer, depth: number): Item[] => {
  if (data.subarray(0, 2).toString("latin1") === "PK") {
    try {
      return depth >= 2 ? [] : docItems(data, depth + 1);
    } catch {
      return [];
    }
  }
  const html = mhtHtml(data[0] === 0xff && data[1] === 0xfe ? data.subarray(2).toString("utf16le") : data.toString("utf8").replace(/^\ufeff/, ""));
  if (/<(html|body|table|p|div|h[1-6]|li)\b/i.test(html)) return htmlItems(html);
  return html.split(/\r\n|\r|\n/).map(squash).filter(Boolean).map((p) => ({ p, style: "" }));
};
/** a web archive (.mht) → its HTML part; anything else comes back as it is */
const mhtHtml = (s: string): string => {
  if (!/^(MIME-Version|Content-Type|Content-Location|From|Date|Subject|X-[A-Za-z-]+)\s*:/im.test(s.slice(0, 1500))) return s;
  const b = /boundary\s*=\s*"?([^";\r\n]+)"?/i.exec(s);
  for (const part of b ? s.split(`--${b[1]!.trim()}`) : [s]) {
    const cut = /\r?\n\r?\n/.exec(part.replace(/^[\r\n]+/, ""));
    if (!cut) continue;
    const p = part.replace(/^[\r\n]+/, "");
    const head = p.slice(0, cut.index);
    const body = p.slice(cut.index + cut[0].length);
    if (!/Content-Type:\s*text\/html/i.test(head)) continue;
    if (/Content-Transfer-Encoding:\s*base64/i.test(head)) return Buffer.from(body, "base64").toString("utf8");
    if (!/Content-Transfer-Encoding:\s*quoted-printable/i.test(head)) return body;
    const bytes = body.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
    return Buffer.from(bytes, "latin1").toString("utf8");
  }
  return s;
};
const SKIP = new Set(["script", "style", "head", "title", "meta", "link", "noscript", "template"]);
const INLINE = new Set(["span", "b", "strong", "i", "em", "u", "a", "font", "sub", "sup", "small", "code", "label", "mark", "s"]);
const allText = (n: Node): string => n.text ?? n.kids.map(allText).join("");
const htmlItems = (html: string): Item[] => {
  const out: Item[] = [];
  let buf = "";
  const flush = () => {
    const t = squash(buf);
    if (t) out.push({ p: t, style: "" });
    buf = "";
  };
  const walk = (n: Node) => {
    for (const k of n.kids) {
      if (k.text !== undefined) buf += k.text;
      else if (SKIP.has(k.name)) continue;
      else if (k.name === "table") {
        flush();
        const trs = k.kids.flatMap((s) => (s.name === "tr" ? [s] : ["thead", "tbody", "tfoot"].includes(s.name) ? s.kids.filter((x) => x.name === "tr") : []));
        const rows = trs.map((tr) => tr.kids.filter((c) => c.name === "td" || c.name === "th").map((c) => squash(allText(c)))).filter((r) => r.length);
        if (rows.length) out.push({ rows });
      } else if (/^h[1-6]$/.test(k.name)) {
        flush();
        const t = squash(allText(k));
        if (t) out.push({ p: t, style: `Heading${k.name[1]}` });
      } else if (INLINE.has(k.name)) walk(k);
      else {
        flush();
        walk(k);
        flush();
      }
    }
  };
  walk(find(parseMarkup(html, true), "body") ?? parseMarkup(html, true));
  flush();
  return out;
};

// ── the technologies
/** how sure the report is that the client uses it; null = leave it out */
const basisOf = (relation: string, validation: string): string | null => {
  const rel = relation.toLowerCase();
  const val = validation.toLowerCase();
  if (/historical|not current|contradict/.test(val)) return null;
  if (rel.includes("internal use")) return val.startsWith("verified") ? "confirmed in use" : "likely in use (public sources)";
  if (rel.includes("job requirement") || rel.includes("hiring")) return "named in the client's job requirements";
  if (rel.includes("customer delivery") || rel.includes("service delivery")) return "used in client delivery work (not necessarily internal)";
  if (rel.includes("partnership")) return "technology partnership (not proof of use)";
  if (rel.includes("possible signal") || rel.includes("unconfirmed")) return "possible signal (unconfirmed)";
  return rel !== "" ? rel : "mentioned in public sources";
};

export const parseTech = (buf: Buffer): Tech => {
  if (buf.subarray(0, 2).toString("latin1") !== "PK") throw new DocError("the Tech Stack is not a Word .docx report");
  const items = docItems(buf);
  let section = "";
  let research = "";
  const status = new Map<string, string>();
  const weak: string[] = [];
  const found = new Map<string, { product: string; rel: string; score: number; category: string; vague: boolean }>();
  for (const it of items) {
    if ("p" in it) {
      section = /^\d+\.\s+(.+)$/.exec(it.p)?.[1] ?? section;
      const leads = /^Unverified leads\b[^:]*:\s*(.+)$/i.exec(it.p)?.[1];
      if (leads) weak.push(...leads.split(/\)\s*,\s*/).map((x) => x.replace(/\s*\(.*$/, "").trim()));
      research = /Research quality\s*:\s*(.+)/i.exec(it.p)?.[1]?.trim() ?? research;
      continue;
    }
    const [first, ...rest] = it.rows;
    if (!first || !rest.length) continue;
    const h = first.map((x) => x.toLowerCase());
    const col = (...names: string[]) => h.findIndex((x) => names.some((n) => x.includes(n)));
    const iProduct = col("product", "platform / service");
    const iTech = iProduct < 0 ? col("technology") : -1;
    const iCat = col("category");
    if (iProduct < 0 && (iTech < 0 || col("postings") < 0)) continue;
    if (/technology stack summary/i.test(section) && iCat < 0) continue;
    const iVal = col("validation");
    const iRel = col("relationship", "internal use vs");
    const iConf = col("confidence");
    const iGrade = col("grade");
    for (const r of rest) {
      const raw = r[iProduct >= 0 ? iProduct : iTech];
      if (r.length < first.length || raw === undefined) continue; // merged sub-area banner rows
      const product = raw.replace(/\s*\(product not specified\)/i, "").replace(/^[ -]+|[ -]+$/g, "");
      const key = product.toLowerCase();
      if (!key || key === "data center" || key.includes("(category)")) continue;
      if (iVal >= 0) status.set(key, r[iVal] ?? "");
      const rel = iRel >= 0 ? (r[iRel] ?? "") : iTech >= 0 ? "job requirement" : "";
      const conf = /0?\.\d+|1\.0/.exec(iConf >= 0 ? (r[iConf] ?? "") : iGrade >= 0 ? (r[iGrade] ?? "") : "");
      const score = conf ? Math.round(Number(conf[0]) * 100) : 0;
      let category = (iCat >= 0 && r[iCat]) || section || "Other";
      if (/india technology footprint/i.test(category)) category = "Hiring demand";
      const old = found.get(key);
      if (!old || score > old.score) found.set(key, { product, rel: rel || (old?.rel ?? ""), score, category, vague: /\(product not specified\)/i.test(raw) });
      else if (rel && !old.rel) old.rel = rel;
    }
  }
  let byCat = new Map<string, TechItem[]>();
  let excluded = 0;
  for (const [key, x] of found) {
    const basis = basisOf(x.rel, status.get(key) ?? "");
    if (basis === null) {
      excluded++;
      weak.push(x.product);
      continue;
    }
    const list = byCat.get(x.category) ?? [];
    list.push({ product: x.product, basis: basis + (x.vague ? "; vendor only - product not specified" : ""), score: x.score });
    byCat.set(x.category, list);
  }
  for (const [c, list] of byCat) byCat.set(c, list.sort((a, b) => b.score - a.score).slice(0, 6));
  let format: Tech["format"] = "structured";
  if (!byCat.size) {
    const g = generic(items);
    byCat = g.byCat;
    excluded += g.excluded;
    format = byCat.size ? "generic" : "text";
  }
  const text = reportText(items);
  if (!byCat.size && !text) throw new DocError("no technologies found in the report");
  return { byCat, excluded, weak: weak.filter(Boolean), research, format, text };
};

const AREA =
  /cloud|erp|crm|hrms|hcm|lms|security|cyber|data|analytic|insight|\bai\b|\bml\b|machine learning|artificial intelligence|infra|network|application|software|platform|database|devops|stack|technolog|\btools?\b|testing|\bqa\b|automation|digital|integration|middleware|collaboration|workplace|iot|scada|plm|\bmes\b|\bbi\b|reporting/i;
const HEADS = [/technolog|product|platform|tool|software|stack|solution|system/, /application|capabilit|vendor|component|module|service|area|name/];
const NOT_HEAD = /evidence|source|context|caveat|validation|status|relationship|confidence|note|comment|description|detail|url|link|date|basis|reason|remark|^#$|s\.?\s*no|sr\.?\s*no|serial/;
const BAD_ROW = /research gap|no qualifying/i;
const BAD_VAL = /not publicly verified|not verified|no evidence|not found|none identified|no vendor attribution/i;
const BLANK = /^(-|—|–|n\/?a|nil|none|not applicable|tbd|unknown|\d+)$/i;
const MENTIONED = "mentioned in the Tech Stack report";

/** any other layout: tables with a technology column, "area | technologies" tables, "Cloud: AWS, Azure" lines */
const generic = (items: Item[]): { byCat: Map<string, TechItem[]>; excluded: number } => {
  const found = new Map<string, { product: string; basis: string; category: string }>();
  let excluded = 0;
  let section = "";
  const add = (value: string, category: string, basis: string) => {
    const cell = value.replace(/^[\u2022\u25CF\-*\u2013\s]+/u, "").trim();
    if (!cell || cell.length > 150 || BLANK.test(cell)) return;
    const parts = cell.split(/\s*[;,]\s*/);
    for (const part of parts.length <= 12 && parts.every((p) => p.length <= 60) ? parts : [cell]) {
      const product = part.replace(/^[ .-]+|[ .-]+$/g, "");
      if (!product || BLANK.test(product) || found.has(product.toLowerCase())) continue;
      found.set(product.toLowerCase(), { product, basis, category: category || "Other" });
    }
  };
  for (const it of items) {
    if ("p" in it) {
      const num = /^\d+(\.\d+)*\.?\s+(.{2,80})$/.exec(it.p);
      if (num) section = num[2]!;
      else if (it.p && /heading/i.test(it.style) && it.p.length <= 80) section = it.p;
      else {
        const kv = /^([^:]{2,40}):\s*(.{2,200})$/.exec(it.p);
        if (kv && AREA.test(kv[1]!) && !BAD_VAL.test(kv[2]!)) add(kv[2]!, kv[1]!.trim(), MENTIONED);
      }
      continue;
    }
    const rows = it.rows;
    if (!rows.length || /source|reference|appendix|gap|question|methodolog/i.test(section)) continue;
    if (found.size && /summary/i.test(section)) continue; // a summary repeats the tables above it
    // the header: the first of the top 3 rows with 2+ filled cells
    const hi = Math.max(0, rows.slice(0, 3).findIndex((r) => r.filter((x) => x.trim()).length >= 2));
    const h = rows[hi]!.map((x) => x.trim().toLowerCase());
    let pc = -1;
    for (const re of HEADS) if (pc < 0) pc = h.findIndex((x) => re.test(x) && !NOT_HEAD.test(x));
    if (pc < 0) {
      for (const r of rows) {
        const key = r[0]?.trim() ?? "";
        const val = r[1]?.trim() ?? "";
        if (r.length < 2 || !key || key.length > 60 || !AREA.test(key) || val.length > 200) continue;
        if (BAD_VAL.test(val) || BAD_ROW.test(r.join(" "))) excluded++;
        else add(val, key, MENTIONED);
      }
      continue;
    }
    const pick = (...res: RegExp[]) => {
      for (const re of res) {
        const i = h.findIndex((x, n) => n !== pc && re.test(x));
        if (i >= 0) return i;
      }
      return -1;
    };
    const rc = pick(/relationship/, /usage|internal use/, /basis/, /signal/, /status/);
    const vc = pick(/validation|caveat/);
    const cc = pick(/category|domain|tower|layer|area/);
    for (const r of rows.slice(hi + 1)) {
      const cell = r[pc];
      if (cell === undefined) continue;
      const rel = r[rc] ?? "";
      const basis = BAD_ROW.test(r.join(" ")) || BAD_VAL.test(`${cell} ${rel}`) ? null : basisOf(rel, r[vc] ?? "");
      if (basis === null) excluded++;
      else add(cell, r[cc]?.trim() || section, rel ? basis : MENTIONED);
    }
  }
  const byCat = new Map<string, TechItem[]>();
  for (const x of found.values()) {
    const list = byCat.get(x.category) ?? [];
    if (list.length < 8) list.push({ product: x.product, basis: x.basis, score: 0 });
    byCat.set(x.category, list);
  }
  return { byCat, excluded };
};

/** the whole report as text (tables as "cell | cell" lines), 12,000 characters at most; '' when under 30 words */
const reportText = (items: Item[]): string => {
  const text = items
    .flatMap((it) => ("p" in it ? [it.p] : it.rows.map((r) => r.map((x) => x.trim()).filter(Boolean).join(" | "))))
    .filter((l) => l.trim())
    .join("\n");
  if ((text.match(/[A-Za-z'-]+/g) ?? []).length < 30) return "";
  return text.length > 12_000 ? `${text.slice(0, 12_000)}\n[... report shortened]` : text;
};
