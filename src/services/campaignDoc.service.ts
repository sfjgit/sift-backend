// File: campaignDoc.service.ts
// Path: src/services/campaignDoc.service.ts
//
// S4.2: CASPA enrichment_management.php ?action=parse_campaign_attachment. A Word (.docx) or PDF file
// holding a whole campaign (the main mail + follow-ups 1–5) is read and split into the six stages, so
// Create & Assign "Type them here" can be filled in one go. Ported from docxExtract /
// parseCampaignStagesFromText / parseCampaignStagesStrictMarkers / renderBodyAsHtml (L564–806):
//   • natural format: "Subject:" / "Body:" for the main mail, then "FOLLOW-UP EMAIL <n>: …" headings,
//     each with its own "Subject:" line and an unlabelled body running to the next heading;
//   • fallback: "FM SUBJECT:" / "FM BODY:" (or "MAIN MAIL …") and "FU<n> SUBJECT:" / "FU<n> BODY:" labels.
// Word tables survive as HTML tables (a placeholder while parsing, swapped back into the body).
// PDFs go through poppler's pdftotext, like CASPA. Nothing is stored: CASPA kept a copy of the file in
// campaign_attachments/, but sift has no file store for campaign content (S3 is not connected).
// No new npm dependency: a .docx is a zip, read here with zlib.

import { execFile } from "child_process";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { inflateRawSync } from "zlib";
import { randomUUID } from "crypto";

export type DocStage = "FRESH" | "FU1" | "FU2" | "FU3" | "FU4" | "FU5";
const STAGE_BY_NO: DocStage[] = ["FRESH", "FU1", "FU2", "FU3", "FU4", "FU5"];

export class DocError extends Error {}

// ── zip (just enough for a .docx): the central directory names each entry and where it starts
export function zipEntry(buf: Buffer, name: string): Buffer | null {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const entryName = buf.toString("utf8", p + 46, p + 46 + nameLen);
    if (entryName === name) {
      if (buf.readUInt32LE(local) !== 0x04034b50) return null;
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + csize);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return inflateRawSync(data);
      return null;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

export const xmlText = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** the text of one <w:p>: its <w:t> runs, tabs and line breaks */
function paraText(xml: string): string {
  let out = "";
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br(?:\s[^>]*)?\/>/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    if (m[1] !== undefined) out += xmlText(m[1]);
    else if (m[0].startsWith("<w:tab")) out += "\t";
    else out += "\n";
  }
  return out;
}

/** the top-level children of `xml` with the given tag (e.g. w:tr inside a table), nested ones left inside */
function children(xml: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<(/?)${tag}(?=[\\s>/])[^>]*?(/?)>`, "g");
  let depth = 0;
  let start = 0;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    if (m[1]) {
      depth--;
      if (depth === 0) out.push(xml.slice(start, re.lastIndex));
    } else if (m[2]) {
      if (depth === 0) out.push("");
    } else {
      if (depth === 0) start = m.index;
      depth++;
    }
  }
  return out;
}

/** CASPA docxTableHtml: first row is the header; cells keep their paragraphs as <br> lines */
function tableHtml(tbl: string): string {
  let html = '<table style="border-collapse:collapse;width:100%;margin:8px 0;font-size:inherit;" border="1" cellpadding="6">';
  children(tbl, "w:tr").forEach((tr, i) => {
    html += "<tr>";
    for (const tc of children(tr, "w:tc")) {
      const cell = children(tc, "w:p")
        .map((p) => esc(paraText(p)))
        .filter((t) => t.trim() !== "")
        .join("<br>");
      html +=
        i === 0
          ? `<th style="background:#e8edf3;text-align:left;padding:6px 8px;border:1px solid #999;">${cell}</th>`
          : `<td style="padding:6px 8px;border:1px solid #999;vertical-align:top;">${cell}</td>`;
    }
    html += "</tr>";
  });
  return html + "</table>";
}

/** CASPA docxExtract: body text with [[DOCXTABLE_n]] where each table was */
export function docxExtract(buf: Buffer): { text: string; tables: string[] } {
  const raw = zipEntry(buf, "word/document.xml");
  if (!raw) throw new DocError("Could not open the .docx file: it may be damaged or not a real Word file.");
  const xml = raw.toString("utf8");
  const bodyStart = xml.indexOf("<w:body");
  const bodyEnd = xml.lastIndexOf("</w:body>");
  if (bodyStart < 0 || bodyEnd < 0) return { text: "", tables: [] };
  const body = xml.slice(xml.indexOf(">", bodyStart) + 1, bodyEnd);

  const lines: string[] = [];
  const tables: string[] = [];
  // walk the body's top-level <w:p> and <w:tbl> in document order
  const re = /<(\/?)w:(p|tbl)(?=[\s>/])[^>]*?(\/?)>/g;
  let depth = 0;
  let kind = "";
  let start = 0;
  for (let m = re.exec(body); m; m = re.exec(body)) {
    const [, close, tag, selfClose] = m;
    if (depth === 0) {
      if (close) continue;
      if (selfClose) {
        if (tag === "p") lines.push("");
        continue;
      }
      kind = tag!;
      start = m.index;
      depth = 1;
      continue;
    }
    if (tag !== kind || selfClose) continue;
    if (close) depth--;
    else depth++;
    if (depth === 0) {
      const el = body.slice(start, re.lastIndex);
      if (kind === "p") lines.push(paraText(el));
      else {
        lines.push(`[[DOCXTABLE_${tables.length}]]`);
        tables.push(tableHtml(el));
      }
    }
  }
  return { text: lines.join("\n").replace(/\n{3,}/g, "\n\n").trim(), tables };
}

/** CASPA extractTextFromPdf: poppler's pdftotext -layout */
export async function pdfText(buf: Buffer): Promise<string> {
  const file = path.join(os.tmpdir(), `sift-doc-${randomUUID()}.pdf`);
  await fs.writeFile(file, buf);
  try {
    const out = await new Promise<string>((resolve, reject) =>
      execFile("pdftotext", ["-layout", file, "-"], { maxBuffer: 32 * 1024 * 1024, timeout: 60_000 }, (err, stdout) =>
        err ? reject(err) : resolve(stdout),
      ),
    );
    return out.trim();
  } catch {
    throw new DocError(
      'Could not read text from this PDF. The server needs poppler-utils (the "pdftotext" command), or the PDF is a scan with no text.',
    );
  } finally {
    await fs.unlink(file).catch(() => undefined);
  }
}

type Parsed = Partial<Record<number, { subject?: string; body?: string }>>;

/** CASPA parseCampaignStagesStrictMarkers: FM SUBJECT: / FM BODY: / FU1 SUBJECT: … each runs to the next label */
function parseStrict(text: string): Parsed {
  const defs: { stage: number; field: "subject" | "body"; re: RegExp }[] = [];
  for (let n = 0; n <= 5; n++) {
    const lead = n === 0 ? "(?:FM|MAIN\\s*MAIL)" : `FU\\s*${n}`;
    defs.push({ stage: n, field: "subject", re: new RegExp(`^[ \\t]*${lead}\\s*SUBJECT\\s*:?`, "im") });
    defs.push({ stage: n, field: "body", re: new RegExp(`^[ \\t]*${lead}\\s*BODY\\s*:?`, "im") });
  }
  const found = defs
    .map((d) => {
      const m = d.re.exec(text);
      return m ? { ...d, labelStart: m.index, valueStart: m.index + m[0].length } : null;
    })
    .filter((f): f is NonNullable<typeof f> => !!f)
    .sort((a, b) => a.valueStart - b.valueStart);
  const out: Parsed = {};
  found.forEach((f, i) => {
    const end = found[i + 1]?.labelStart ?? text.length;
    (out[f.stage] ??= {})[f.field] = text.slice(f.valueStart, Math.max(f.valueStart, end)).trim();
  });
  return out;
}

/** CASPA parseEmailSection: the first "Subject:" line, then "Body:" if there is one, else the rest */
function parseSection(section: string): { subject: string; body: string } {
  const sm = /Subject\s*:\s*/i.exec(section);
  if (!sm) return { subject: "", body: "" };
  const subjStart = sm.index + sm[0].length;
  const eol = section.indexOf("\n", subjStart);
  const subjEnd = eol < 0 ? section.length : eol;
  const after = section.slice(subjEnd);
  const bm = /Body\s*:\s*/i.exec(after);
  return {
    subject: section.slice(subjStart, subjEnd).trim(),
    body: (bm ? after.slice(bm.index + bm[0].length) : after).trim(),
  };
}

/** CASPA parseCampaignStagesFromText */
export function parseStages(text: string): Parsed {
  if (!/Subject\s*:/i.test(text) && !/FOLLOW[\s-]*UP\s+EMAIL\s+\d+\s*:/i.test(text)) return parseStrict(text);
  const heads: { stage: number; start: number }[] = [];
  const re = /FOLLOW[\s-]*UP\s+EMAIL\s+(\d+)\s*:/gi;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 5) heads.push({ stage: n, start: m.index });
  }
  heads.sort((a, b) => a.start - b.start);
  const out: Parsed = { 0: parseSection(text.slice(0, heads[0]?.start ?? text.length)) };
  heads.forEach((h, i) => {
    out[h.stage] = parseSection(text.slice(h.start, heads[i + 1]?.start ?? text.length));
  });
  return out;
}

/** paragraphs stay plain text (the form is a text box); a Word table goes back in as its HTML table */
function bodyText(body: string, tables: string[]): string {
  return body
    .split(/(\[\[DOCXTABLE_\d+\]\])/)
    .map((part) => {
      const t = /^\[\[DOCXTABLE_(\d+)\]\]$/.exec(part);
      return t ? (tables[Number(t[1])] ?? "") : part.trim().replace(/\n{3,}/g, "\n\n");
    })
    .filter((p) => p !== "")
    .join("\n\n");
}

/** CASPA resolveAutoCampaignDate (India time): weekends → Monday; a weekday from 18:00 → the next working day */
export function autoCampaignDate(now = new Date()): string {
  const ist = new Date(now.getTime() + 330 * 60_000);
  const dow = ist.getUTCDay(); // 0 Sun … 6 Sat
  const add = (d: number) => ist.setUTCDate(ist.getUTCDate() + d);
  if (dow === 6) add(2);
  else if (dow === 0) add(1);
  else if (ist.getUTCHours() >= 18) {
    add(1);
    const d2 = ist.getUTCDay();
    if (d2 === 6) add(2);
    else if (d2 === 0) add(1);
  }
  return ist.toISOString().slice(0, 10);
}

export interface ParsedCampaignDoc {
  stages: { stage: DocStage; subject: string; body: string }[];
  warnings: string[];
  extractedChars: number;
  hasTables: boolean;
  resolvedDate: string;
}

export async function parseCampaignDoc(buf: Buffer, fileName: string): Promise<ParsedCampaignDoc> {
  const ext = path.extname(fileName).toLowerCase();
  if (ext !== ".docx" && ext !== ".pdf") throw new DocError("Only .docx and .pdf files are supported.");
  const { text, tables } = ext === ".docx" ? docxExtract(buf) : { text: await pdfText(buf), tables: [] as string[] };
  if (!text.trim()) throw new DocError("The file was read but has no text in it.");

  const parsed = parseStages(text);
  const stages = STAGE_BY_NO.flatMap((stage, n) => {
    const s = parsed[n];
    return s ? [{ stage, subject: (s.subject ?? "").trim(), body: bodyText(s.body ?? "", tables) }] : [];
  });
  const warnings: string[] = [];
  const fm = stages.find((s) => s.stage === "FRESH");
  if (!fm?.subject || !fm.body)
    warnings.push("Main mail subject / body not found (or empty). The main mail is required, so the campaign can't be created until it's fixed.");
  for (let n = 1; n <= 5; n++) if (!parsed[n]) warnings.push(`FU${n} not found in the document: that follow-up will be skipped.`);
  return { stages, warnings, extractedChars: text.length, hasTables: tables.length > 0, resolvedDate: autoCampaignDate() };
}
