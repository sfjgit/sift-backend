// File: action.service.ts
// Path: src/services/ai/action.service.ts
//
// AI actions. Phase 2 (14 Nov 2026) lifted read-only for safe jobs; phase 3
// (24 Dec 2026) lets the assistant do whatever the PERSON'S ROLE lets them do.
//
// The assistant PROPOSES; the person confirms on screen; the person's browser
// then calls the app's normal endpoints, with the person's own login, so every
// permission, scope and validation rule of the page applies again there. Every
// change lands in the recycle bin with an Undo, tagged "by AI". The AI itself
// still writes nothing, and its database user is still read-only.
//
//   "assign these to Ravi"                 → assign clients            (clients.assign)
//   "move her SPOCs to Priya"              → new handler for SPOCs     (spocs.assign)
//   "mark these as In Discussion"          → sales status of SPOCs     (spocs.update)
//   "change his phone to 98…"              → edit the open SPOC        (spocs.update)
//   "set the website to acme.com"          → edit the open client      (clients.update)
//   "add a note: wants a call in March"    → a note on the client      (client_notes.create)
//   "remind me to call him on Friday"      → a task on the client      (client_notes.create)
//   "add Ravi Kumar, HR head, ravi@x.com"  → a new SPOC                (spocs.create)
//   "create a client called Acme Ltd"      → a new client              (clients.create)
//   "delete this SPOC"                     → delete (super admin)      (spocs.delete / clients.delete)
//
// Only the tools the person's role allows are offered to the model at all, so it
// cannot even propose anything else. Never: sending, approving, running the
// pipeline (sift only queues mail for n8n; that stays on its own screens).

import { z } from "zod";
import type { AuthUser } from "@/types/express";
import type { PermissionMap } from "@/services/permission.service";
import prisma from "@/utils/prisma/client";
import { listClientsQuery, listSpocsQuery } from "@/validators/client.validators";
import { clientIdsFor } from "@/controller/client.controller";
import { spocIdsFor } from "@/controller/spoc.controller";
import { ambiguous, entityHints, extractEntities, type Entity } from "@/services/ai/entities.service";
import { LlmError, llm, type LlmTool } from "@/services/ai/llm.service";
import { llmConfigured } from "@/services/ai/settings.service";
import { logAi } from "@/services/ai/audit.service";

export const MAX_RECORDS = 100;
/** deletes are rarer and heavier: smaller batches */
export const MAX_DELETES = 25;

export const ACTION_RE = new RegExp(
  [
    // phase 2
    String.raw`\b(assign|re-?assign|allot|allocate|transfer|hand ?over|give (these|them|this|it|her|his|their|all)|move (these|them|this|it|her|his|their|all)|set (the |their |its )?(sales )?status|mark (these|them|this|it|all)|change (the |their |its )?(sales )?status|make (me|him|her) the (owner|handler))\b`,
    // notes
    String.raw`\b(add|write|leave|put|log|make) (a |an |one )?(quick )?(note|comment)\b|^\s*note( that|:)`,
    // tasks / reminders
    String.raw`\b(add|create|set( up)?|make|schedule|book|fix|arrange|plan|organi[sz]e|line up) (a |an |one |the )?(new |quick |short |follow[- ]?up )?(task|follow[- ]?up|reminder|call|meeting|to-?do|visit|demo)\b|\bremind (me|him|her|them)\b|\b(meet|meeting) (with )?(him|her|them|this)\b`,
    // new records
    String.raw`\b(add|create|new|make) (a |an )?(new )?(spoc|contact|person|client|company|account)\b|\badd [A-Z][a-z]+ [A-Z][a-z]+ (as|to)\b`,
    // field edits
    String.raw`\b(update|change|set|correct|fix|edit|replace) (his |her |their |its |the |this )?(spoc'?s? |client'?s? |company'?s? |contact'?s? )?(e-?mail|phone|mobile|number|designation|title|role|department|website|site|linkedin|first name|last name|name|short ?name|group)\b`,
    // deletes (planned only when the role may delete; rejected kindly otherwise)
    String.raw`\b(delete|remove|deactivate|trash|bin) (this|these|them|it|those|that|all( of)?( these| them)?|the selected)\b`,
    String.raw`\b(delete|remove|deactivate|trash) .{0,40}\b(spocs?|clients?|contacts?|records?|compan(y|ies))\b`,
  ].join("|"),
  "i",
);
export const DELETE_RE = /\b(delete|remove|erase|wipe|purge|destroy|drop|deactivate|trash)\b/i;
const SEND_RE = /\b(send|e-?mail (him|her|them|these|this|it)|mail (him|her|them|these)|whatsapp (him|her|them|these)|run the pipeline|run pipeline|approve|reject)\b/i;
/**
 * Names in these requests are NEW people / companies or free text ("add Ravi Kumar as
 * HR head", "note: Ravi called back"), not users to pick — so a first name shared by
 * two users must not stop them with "which Ravi?".
 */
const NAMES_ARE_TEXT_RE = /\b(add|create|new|make) (a |an )?(new )?(spoc|contact|person|client|company|account)\b|\b(note|comment)\b|\bcalled\b|\bnamed\b/i;
const ADD_PERSON_RE = /\b[Aa]dd [A-Z][a-z]+( [A-Z][a-z.]+)* (as|to)\b/;
export const namesAreText = (said: string) => NAMES_ARE_TEXT_RE.test(said) || ADD_PERSON_RE.test(said);

/** "add a note that he asked us to send the brochure" is a note, not a send */
const NOTE_LIKE = /\b(note|comment|task|remind|reminder|follow[- ]?up|to-?do)\b/i;

export type ActionType =
  | "assign_clients"
  | "reassign_spocs"
  | "set_sales_status"
  | "update_spoc"
  | "update_client"
  | "add_note"
  | "create_task"
  | "schedule_meeting"
  | "create_spoc"
  | "create_client"
  | "delete_spocs"
  | "delete_clients";

/** one call to the app's own API — made by the person's browser, with their login */
export interface ActionCall {
  method: "POST" | "PATCH" | "DELETE";
  path: string;
  body?: Record<string, unknown>;
}

/**
 * One input box on the proposal card: it edits `calls[call].body[key]` before the person confirms.
 * The assistant fills what was said; what it doesn't know stays empty (required ones block the
 * confirm button) — real inputs instead of "pick one of these" questions.
 */
export interface ActionField {
  key: string;
  /** which call's body (default 0) */
  call?: number;
  label: string;
  type: "text" | "textarea" | "email" | "tel" | "datetime" | "select" | "checkbox";
  required?: boolean;
  hint?: string;
  /** select: the choices; `also` = more body keys a choice sets (a client type → its business unit) */
  options?: { value: string; label: string; also?: Record<string, unknown> }[];
}

export interface ActionProposal {
  type: ActionType;
  title: string;
  detail: string;
  count: number;
  sample: string[];
  /** the body for the app's own endpoint (phase-2 types; kept for older screens) */
  body: Record<string, unknown>;
  /** what confirming does, in order (every proposal has these) */
  calls: ActionCall[];
  /** irreversible-looking (deletes): the screen asks for a button press, never a typed "yes" */
  danger?: boolean;
  /** the confirm button's words */
  confirmLabel?: string;
  /** where to go after it is done (a new record) */
  openAfter?: "created";
  /**
   * schedule_meeting: what was understood, for the booking form the card opens (the form saves
   * it — POST /meetings — once every mandatory field is there; `calls` is empty)
   */
  draft?: Record<string, unknown>;
  /** mandatory things still to give, in words */
  missing?: string[];
  /** the card's input boxes (see ActionField) */
  fields?: ActionField[];
}

type Page = { kind: "clients" | "spocs" | "client" | "spoc" | "other"; id?: string };

const TARGET = { type: "string", enum: ["page", "this", "client_spocs", "named"], description: "page = everything listed on the current page (its filters); this = the record that is open; client_spocs = all SPOCs of the open client; named = the {client_N} placeholders given" };
const DATE = { type: "string", description: "YYYY-MM-DD, or one {date_range_N} placeholder" };

/** every action, with the permission it needs; the model only ever sees the ones allowed */
interface ToolDef {
  tool: LlmTool;
  /** what the person can say it does, for "here is what I can do" */
  can: string;
  allowed: (perms: PermissionMap, user: AuthUser) => boolean;
}

const TOOL_DEFS: ToolDef[] = [
  {
    can: "assign clients to people",
    allowed: (p) => !!p["clients.assign"],
    tool: {
      name: "propose_assign_clients",
      description: "Assign clients to people (owners).",
      input_schema: {
        type: "object",
        properties: {
          target: TARGET,
          clients: { type: "string", description: "{client_N} placeholders, comma-separated (target named)" },
          to: { type: "string", description: '"me" or {user_N} placeholders, comma-separated' },
          mode: { type: "string", enum: ["add", "replace"], description: "add = keep current owners too (default); replace = only these people" },
        },
        required: ["target", "to"],
        additionalProperties: false,
      },
    },
  },
  {
    can: "give SPOCs a new handler",
    allowed: (p) => !!p["spocs.assign"],
    tool: {
      name: "propose_reassign_spocs",
      description: "Give SPOCs (client contacts) a new handler.",
      input_schema: {
        type: "object",
        properties: { target: TARGET, to: { type: "string", description: '"me" or one {user_N} placeholder' } },
        required: ["target", "to"],
        additionalProperties: false,
      },
    },
  },
  {
    can: "set the sales status of SPOCs",
    allowed: (p) => !!p["spocs.update"],
    tool: {
      name: "propose_set_sales_status",
      description: "Set the sales status of SPOCs.",
      input_schema: {
        type: "object",
        properties: { target: TARGET, status: { type: "string", description: "one {sales_status_N} placeholder" } },
        required: ["target", "status"],
        additionalProperties: false,
      },
    },
  },
  {
    can: "correct a SPOC's details (email, phone, designation…)",
    allowed: (p) => !!p["spocs.update"],
    tool: {
      name: "propose_update_spoc",
      description: "Change contact details of the ONE SPOC that is open. Only the fields the person gave.",
      input_schema: {
        type: "object",
        properties: {
          firstName: { type: "string" },
          lastName: { type: "string" },
          email: { type: "string" },
          phone: { type: "string" },
          designation: { type: "string" },
          department: { type: "string" },
          linkedinUrl: { type: "string" },
        },
        additionalProperties: false,
      },
    },
  },
  {
    can: "correct a client's details (website, short name, group, LinkedIn)",
    allowed: (p) => !!p["clients.update"],
    tool: {
      name: "propose_update_client",
      description: "Change details of the ONE client that is open. Only the fields the person gave.",
      input_schema: {
        type: "object",
        properties: {
          website: { type: "string" },
          shortName: { type: "string" },
          groupName: { type: "string", description: "company group, e.g. Tata Group" },
          linkedinUrl: { type: "string" },
        },
        additionalProperties: false,
      },
    },
  },
  {
    can: "add a note to a client or SPOC",
    allowed: (p) => !!p["client_notes.create"],
    tool: {
      name: "propose_add_note",
      description: "Add a note (comment) on the open client or SPOC, or on a named client.",
      input_schema: {
        type: "object",
        properties: {
          target: { type: "string", enum: ["this", "named"] },
          client: { type: "string", description: "one {client_N} placeholder (target named)" },
          content: { type: "string", description: "the note, in the person's words; keep placeholders as they are" },
        },
        required: ["target", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    can: "schedule a meeting (it asks for what's missing: when, virtual or in person…)",
    allowed: (p) => !!p["client_notes.create"],
    tool: {
      name: "propose_schedule_meeting",
      description:
        "Schedule a meeting with a SPOC. Fill ONLY what the person said — never guess a date, time or mode; leave it out and the form asks for it.",
      input_schema: {
        type: "object",
        properties: {
          target: { type: "string", enum: ["this", "named", "none"], description: "this = the open client / SPOC; named = a {client_N}; none = not said" },
          client: { type: "string", description: "one {client_N} placeholder (target named)" },
          spocName: { type: "string", description: "the person met, as said (on a client's page), keep placeholders" },
          date: DATE,
          time: { type: "string", description: "HH:MM 24-hour India time, only if said (\"3 pm\" = 15:00)" },
          mode: { type: "string", enum: ["virtual", "offline"], description: "virtual = online / Teams / Meet / Zoom / call; offline = in person / visit / at their office. Only if said." },
          link: { type: "string", description: "the meeting link, or for in person the place, only if given" },
          about: { type: "string", description: "what it is about, in the person's words, if said" },
          theirPeople: { type: "string", description: "other client-side attendees' names, if said" },
          ourPeople: { type: "string", description: '"me" and/or {user_N} placeholders who join from our side, if said' },
        },
        required: ["target"],
        additionalProperties: false,
      },
    },
  },
  {
    can: "create a task or a call reminder",
    allowed: (p) => !!p["client_notes.create"],
    tool: {
      name: "propose_create_task",
      description: "Create a task or a call reminder on the open client or SPOC, or on a named client. Meetings → propose_schedule_meeting.",
      input_schema: {
        type: "object",
        properties: {
          target: { type: "string", enum: ["this", "named"] },
          client: { type: "string", description: "one {client_N} placeholder (target named)" },
          kind: { type: "string", enum: ["TASK", "CALL"] },
          title: { type: "string", description: "short: what needs doing; keep placeholders as they are" },
          due: DATE,
          time: { type: "string", description: "HH:MM, 24-hour, India time — only if a time was said (\"at 3 pm\" = 15:00)" },
          noDate: { type: "boolean", description: "true only when they said it has no date / no deadline" },
          assignee: { type: "string", description: '"me" (default) or one {user_N} placeholder' },
        },
        required: ["target", "title"],
        additionalProperties: false,
      },
    },
  },
  {
    can: "add a new SPOC to a client",
    allowed: (p) => !!p["spocs.create"],
    tool: {
      name: "propose_create_spoc",
      description: "Add a new SPOC (contact person) to the open client or a named client.",
      input_schema: {
        type: "object",
        properties: {
          target: { type: "string", enum: ["this", "named"] },
          client: { type: "string", description: "one {client_N} placeholder (target named)" },
          firstName: { type: "string" },
          lastName: { type: "string" },
          email: { type: "string" },
          phone: { type: "string" },
          designation: { type: "string" },
          department: { type: "string" },
          businessUnit: { type: "string", description: "one {business_unit_N} placeholder, if said" },
          serviceLine: { type: "string", description: "one {service_line_N} placeholder, if said" },
          handler: { type: "string", description: '"me" (default) or one {user_N} placeholder' },
        },
        required: ["target", "firstName"],
        additionalProperties: false,
      },
    },
  },
  {
    can: "create a new client",
    allowed: (p) => !!p["clients.create"],
    tool: {
      name: "propose_create_client",
      description: "Create a new client — a company, a government body or a college / university. A name that is a {client_N} placeholder already exists.",
      input_schema: {
        type: "object",
        properties: {
          name: { type: "string" },
          type: { type: "string", enum: ["company", "government", "institution"], description: "only if said or unmistakable from the name (\"… University\", \"Ministry of …\", \"… Pvt Ltd\"); never guess" },
          website: { type: "string" },
          groupName: { type: "string" },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
  },
  {
    can: "delete SPOCs (they go to the recycle bin)",
    allowed: (p, u) => !!p["spocs.delete"] && u.isSuperAdmin,
    tool: {
      name: "propose_delete_spocs",
      description: "Delete (deactivate) SPOCs.",
      input_schema: { type: "object", properties: { target: TARGET }, required: ["target"], additionalProperties: false },
    },
  },
  {
    can: "delete clients (they go to the recycle bin)",
    allowed: (p, u) => !!p["clients.delete"] && u.isSuperAdmin,
    tool: {
      name: "propose_delete_clients",
      description: "Delete clients.",
      input_schema: {
        type: "object",
        properties: { target: TARGET, clients: { type: "string", description: "{client_N} placeholders, comma-separated (target named)" } },
        required: ["target"],
        additionalProperties: false,
      },
    },
  },
];

const META_TOOLS: LlmTool[] = [
  {
    name: "ask_clarification",
    description: 'Unclear who / what / to whom. One short "Do you mean …?" question, 2-4 options that are complete requests.',
    input_schema: { type: "object", properties: { question: { type: "string" }, options: { type: "array", items: { type: "string" }, maxItems: 4 } }, required: ["question"], additionalProperties: false },
  },
  {
    name: "reject_request",
    description: "Anything that is not one of the actions offered (sending, approving, running the pipeline, or an action not in the list…).",
    input_schema: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"], additionalProperties: false },
  },
];

/** what this person may ask the assistant to do (also used by the guide / manual) */
export const allowedActions = (perms: PermissionMap, user: AuthUser) => TOOL_DEFS.filter((d) => d.allowed(perms, user));

const canSentence = (defs: ToolDef[]) => {
  const c = defs.map((d) => d.can);
  if (!c.length) return "Your role doesn't let you change records, so I can only find and explain things for you.";
  return `With your role I can ${c.length === 1 ? c[0] : `${c.slice(0, -1).join(", ")} and ${c[c.length - 1]}`}.`;
};

const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);

const SYSTEM = (page: Page, defs: ToolDef[]) => `You turn a request into ONE proposed CRM action. A person will see your proposal and confirm it — you never act yourself.
Actions this person may ask for: ${defs.map((d) => d.tool.name).join(", ")}. Anything else → reject_request.
Today is ${today()} (India).
The user is on: ${page.kind === "clients" ? "the Clients list" : page.kind === "spocs" ? "the SPOCs list" : page.kind === "client" ? "one client's page" : page.kind === "spoc" ? "one SPOC's page" : "a page with no records"}.
"these / them / all" = target page. "this / it / him / her" on a record page = target this. On a client's page, its SPOCs = target client_spocs.
Names are masked as {placeholders}; use them exactly. "me" / "myself" = "me". Never invent a placeholder.
Free text (a note, a task title) is the person's own words, trimmed — never add facts.
Meetings (meet, visit, demo, call scheduled with someone at a time) → propose_schedule_meeting. Never guess what wasn't said: a missing date, time or mode is asked for by the form.
For EVERY action: fill a field only with what was said or is unmistakable — never invent a date, a type, a person, a business unit or a value. Leave it out; the app asks for what is required and says what is optional. These are real sales records.
Missing details are NOT a reason to ask: for a task, a SPOC, a client or a note, call its propose_ tool with what was said and leave the rest out — the card shows input boxes for everything, the required ones empty.
Call ask_clarification only when you cannot tell WHICH action is meant or WHICH client / person / records — never to collect a value (a name, a date, a type).`;

const ids = (s: unknown) => (typeof s === "string" ? s.split(",").map((x) => x.trim()).filter(Boolean) : []);
const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export type PlanResult =
  | { kind: "action"; proposal: ActionProposal; message: string }
  | { kind: "clarify"; message: string; options?: string[] }
  /** the name matched several people — pick one, then the request is re-asked in full */
  | { kind: "choose"; message: string; name: string; options: { value: string; label: string }[] }
  | { kind: "rejected"; message: string }
  | { kind: "error"; message: string };

export const planAction = async (
  user: AuthUser,
  perms: PermissionMap,
  prompt: string,
  page: Page,
  filters: Record<string, string>,
): Promise<PlanResult> => {
  const startedAt = Date.now();
  const defs = allowedActions(perms, user);
  const can = canSentence(defs);

  if (DELETE_RE.test(prompt) && !defs.some((d) => d.tool.name.startsWith("propose_delete")))
    return {
      kind: "rejected",
      message: `Your role can't delete records${perms["spocs.delete"] || perms["clients.delete"] ? " (only a super admin can)" : ""}. ${can}`,
    };
  if (SEND_RE.test(prompt) && !NOTE_LIKE.test(prompt))
    return { kind: "rejected", message: `Sending, approving and running the pipeline you do on their own pages — I don't do those. ${can}` };
  if (!defs.length) return { kind: "rejected", message: can };
  if (!llmConfigured()) return { kind: "error", message: "The AI isn't set up yet (no API key)." };

  const ex = await extractEntities(prompt);

  // "assign this to Ajay" with two Ajays: ask first. Before the LLM, so a question
  // we cannot answer never costs anything, and nothing is assigned to a guess.
  const unclear = namesAreText(prompt) ? undefined : ambiguous(ex.entities)[0];
  if (unclear)
    return { kind: "choose", message: `Which ${unclear.label}?`, name: unclear.label, options: unclear.options! };

  let answer;
  try {
    answer = await llm().call({
      system: SYSTEM(page, defs),
      user: `Request: ${ex.masked}\nPlaceholders: ${JSON.stringify(entityHints(ex.entities))}`,
      tools: [...defs.map((d) => d.tool), ...META_TOOLS],
    });
  } catch (e) {
    return { kind: "error", message: e instanceof LlmError && e.code === "timeout" ? "The AI didn't answer in time. Please try again." : "I couldn't work that out. Try saying it another way." };
  }
  await logAi({ user, mode: "COMMAND", usageMode: "COMMAND", input: prompt, tier: "llm", outcome: "success", action: `plan_${answer.tool}`, params: answer.input, countsToQuota: true, model: answer.model, usage: answer.usage, startedAt });

  const input = (answer.input ?? {}) as Record<string, unknown>;
  if (answer.tool === "reject_request") return { kind: "rejected", message: `That's not something I can do for you. ${can}` };
  if (answer.tool === "ask_clarification") {
    const q = z.object({ question: z.string().min(1).max(300), options: z.array(z.string().max(160)).max(4).optional() }).safeParse(input);
    return q.success ? { kind: "clarify", message: q.data.question.replace(/^(\s*do you mean[:,]?\s+)+/i, "Do you mean "), ...(q.data.options && { options: q.data.options }) } : { kind: "error", message: "Try saying it another way." };
  }
  // belt and braces: the model can only call what it was given, but check again
  if (!defs.some((d) => d.tool.name === answer.tool)) return { kind: "rejected", message: `Your role can't do that. ${can}` };

  const byPh = (ph: string): Entity | undefined => ex.entities.find((e) => e.ph === ph.trim());
  /** put the real names back into free text ("call {user_1}" → "call Priya") */
  const unmask = (s: string) => s.replace(/\{[a-z_:]+_\d+\}/gi, (ph) => byPh(ph)?.label ?? ph);
  const text = (v: unknown, max: number) => {
    const s = str(v, max * 2);
    return s ? unmask(s).slice(0, max) : undefined;
  };
  const people = async (raw: unknown) => {
    const out: { id: string; name: string }[] = [];
    for (const p of ids(raw)) {
      if (/^me$/i.test(p)) out.push({ id: user.id, name: "you" });
      else {
        const e = byPh(p);
        if (e?.kind === "user" && e.value) out.push({ id: e.value, name: e.label });
      }
    }
    return out;
  };
  const dateOf = (v: unknown) => {
    const s = str(v, 40);
    if (!s) return undefined;
    const e = byPh(s);
    if (e?.kind === "date_range" && e.from) return e.from;
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : undefined;
  };

  // the records the action is about
  const target = String(input.target ?? "");
  const clients = async () => {
    if (target === "this" && page.kind === "client" && page.id) {
      const c = await prisma.client.findFirst({ where: { id: page.id, deletedAt: null }, select: { id: true, name: true } });
      return c ? { total: 1, rows: [c] } : { total: 0, rows: [] };
    }
    if (target === "named") {
      const rows = ids(input.clients ?? input.client).map(byPh).filter((e): e is Entity => e?.kind === "client" && !!e.value).map((e) => ({ id: e.value!, name: e.label }));
      return { total: rows.length, rows };
    }
    if (page.kind !== "clients") return null;
    const q = listClientsQuery.safeParse(filters);
    return clientIdsFor({ user, scope: perms["clients.read"], figures: !!perms["client_financials.read"] }, q.success ? q.data : listClientsQuery.parse({}), MAX_RECORDS);
  };
  const spocs = async () => {
    if (target === "this" && page.kind === "spoc" && page.id) {
      const s = await prisma.clientSpoc.findFirst({ where: { id: page.id }, select: { id: true, firstName: true, lastName: true } });
      return s ? { total: 1, rows: [{ id: s.id, name: `${s.firstName} ${s.lastName ?? ""}`.trim() }] } : { total: 0, rows: [] };
    }
    if ((target === "client_spocs" || target === "this") && page.kind === "client" && page.id) {
      const q = listSpocsQuery.parse({ clientId: page.id });
      return spocIdsFor({ user, scope: perms["spocs.read"] }, q, MAX_RECORDS);
    }
    if (page.kind !== "spocs") return null;
    const q = listSpocsQuery.safeParse(filters);
    return spocIdsFor({ user, scope: perms["spocs.read"] }, q.success ? q.data : listSpocsQuery.parse({}), MAX_RECORDS);
  };
  /** one client to write on: the open client, the open SPOC's client, or a named one */
  const oneClient = async (): Promise<{ id: string; name: string; spocId?: string; spocName?: string } | null> => {
    if (target === "named") {
      const e = byPh(String(input.client ?? ""));
      return e?.kind === "client" && e.value ? { id: e.value, name: e.label } : null;
    }
    if (page.kind === "client" && page.id) {
      const c = await prisma.client.findFirst({ where: { id: page.id, deletedAt: null }, select: { id: true, name: true } });
      return c;
    }
    if (page.kind === "spoc" && page.id) {
      const s = await prisma.clientSpoc.findFirst({ where: { id: page.id }, select: { id: true, firstName: true, lastName: true, client: { select: { id: true, name: true } } } });
      return s ? { id: s.client.id, name: s.client.name, spocId: s.id, spocName: `${s.firstName} ${s.lastName ?? ""}`.trim() } : null;
    }
    return null;
  };
  const tooMany = (n: number, what: string, max = MAX_RECORDS) => ({ kind: "clarify" as const, message: `That's ${n} ${what} — I do at most ${max} at a time. Filter the page down first, then ask again.` });
  const nothing = (what: string) => ({ kind: "clarify" as const, message: `I can't tell which ${what} you mean. Open the list (or the record) and say “these” or “this”, or name the client.` });
  const action = (message: string, proposal: Omit<ActionProposal, "body"> & { body?: Record<string, unknown> }): PlanResult => ({
    kind: "action",
    message,
    proposal: { body: proposal.calls[0]?.body ?? {}, ...proposal },
  });

  if (answer.tool === "propose_assign_clients") {
    const to = await people(input.to);
    if (!to.length) return { kind: "clarify", message: "Who should they be assigned to? Say a name, or “me”." };
    const list = await clients();
    if (!list || !list.rows.length) return nothing("clients");
    if (list.total > MAX_RECORDS) return tooMany(list.total, "clients");
    const replace = input.mode === "replace";
    const names = to.map((p) => p.name).join(" and ");
    const body = { clientIds: list.rows.map((r) => r.id), userIds: to.map((p) => p.id), mode: replace ? "replace" : "add", note: "Assigned with the AI assistant" };
    return action(`Ready to assign ${plural(list.total, "client")} to ${names}. Check and confirm.`, {
      type: "assign_clients",
      title: `Assign ${plural(list.total, "client")} to ${names}`,
      detail: replace ? "Current owners are replaced." : "Current owners stay; these people are added.",
      count: list.total,
      sample: list.rows.slice(0, 8).map((r) => r.name),
      calls: [{ method: "POST", path: "/clients/assign", body }],
    });
  }

  if (answer.tool === "propose_reassign_spocs") {
    const to = (await people(input.to))[0];
    if (!to) return { kind: "clarify", message: "Who should handle them? Say a name, or “me”." };
    const list = await spocs();
    if (!list || !list.rows.length) return nothing("SPOCs");
    if (list.total > MAX_RECORDS) return tooMany(list.total, "SPOCs");
    const body = { spocIds: list.rows.map((r) => r.id), assignToId: to.id, reason: "Reassigned with the AI assistant" };
    return action(`Ready to give ${plural(list.total, "SPOC")} to ${to.name}. Check and confirm.`, {
      type: "reassign_spocs",
      title: `Give ${plural(list.total, "SPOC")} to ${to.name}`,
      detail: "The new handler owns them from now; the old one is kept in their history.",
      count: list.total,
      sample: list.rows.slice(0, 8).map((r) => r.name),
      calls: [{ method: "PATCH", path: "/spocs/bulk-assign", body }],
    });
  }

  if (answer.tool === "propose_set_sales_status") {
    const st = byPh(String(input.status ?? ""));
    if (!st || st.kind !== "lookup:SALES_STATUS" || !st.value) return { kind: "clarify", message: "Which sales status? Say it as it appears, e.g. “In Discussion”." };
    const list = await spocs();
    if (!list || !list.rows.length) return nothing("SPOCs");
    if (list.total > MAX_RECORDS) return tooMany(list.total, "SPOCs");
    const body = { spocIds: list.rows.map((r) => r.id), salesStatusId: st.value };
    return action(`Ready to set ${plural(list.total, "SPOC")} to “${st.label}”. Check and confirm.`, {
      type: "set_sales_status",
      title: `Set ${plural(list.total, "SPOC")} to “${st.label}”`,
      detail: "Each SPOC's history records the old and the new status.",
      count: list.total,
      sample: list.rows.slice(0, 8).map((r) => r.name),
      calls: [{ method: "PATCH", path: "/spocs/bulk-update", body }],
    });
  }

  if (answer.tool === "propose_update_spoc") {
    if (page.kind !== "spoc" || !page.id) return { kind: "clarify", message: "Open the SPOC first, then tell me what to change." };
    const s = await prisma.clientSpoc.findFirst({
      where: { id: page.id },
      select: { id: true, firstName: true, lastName: true, email: true, phone: true, designation: true, department: true, linkedinUrl: true },
    });
    if (!s) return nothing("SPOC");
    const LABEL = { firstName: "First name", lastName: "Last name", email: "Email", phone: "Phone", designation: "Designation", department: "Department", linkedinUrl: "LinkedIn" } as const;
    const body: Record<string, string> = {};
    const lines: string[] = [];
    for (const k of Object.keys(LABEL) as (keyof typeof LABEL)[]) {
      const v = text(input[k], k === "linkedinUrl" ? 500 : 200);
      if (v === undefined || v === (s[k] ?? "")) continue;
      body[k] = k === "email" ? v.toLowerCase() : v;
      lines.push(`${LABEL[k]}: ${s[k] || "—"} → ${body[k]}`);
    }
    if (!lines.length) return { kind: "clarify", message: "What should I change? Say the field and the new value, e.g. “change his phone to 98450 12345”." };
    const name = `${s.firstName} ${s.lastName ?? ""}`.trim();
    return action(`Ready to update ${name}. Check and confirm.`, {
      type: "update_spoc",
      title: `Update ${name}`,
      detail: "The SPOC's history keeps the old values.",
      count: 1,
      sample: lines,
      calls: [{ method: "PATCH", path: `/spocs/${s.id}`, body }],
    });
  }

  if (answer.tool === "propose_update_client") {
    if (page.kind !== "client" || !page.id) return { kind: "clarify", message: "Open the client first, then tell me what to change." };
    const c = await prisma.client.findFirst({ where: { id: page.id, deletedAt: null }, select: { id: true, name: true, website: true, shortName: true, linkedinUrl: true, company: { select: { groupName: true } } } });
    if (!c) return nothing("client");
    const LABEL = { website: "Website", shortName: "Short name", groupName: "Group", linkedinUrl: "LinkedIn" } as const;
    const cur: Record<keyof typeof LABEL, string | null> = { website: c.website, shortName: c.shortName, groupName: c.company?.groupName ?? null, linkedinUrl: c.linkedinUrl };
    const body: Record<string, string> = {};
    const lines: string[] = [];
    for (const k of Object.keys(LABEL) as (keyof typeof LABEL)[]) {
      let v = text(input[k], 300);
      if (v === undefined) continue;
      if ((k === "website" || k === "linkedinUrl") && !/^https?:\/\//i.test(v)) v = `https://${v}`;
      if (v === (cur[k] ?? "")) continue;
      body[k] = v;
      lines.push(`${LABEL[k]}: ${cur[k] || "—"} → ${v}`);
    }
    if (!lines.length) return { kind: "clarify", message: "What should I change? Say the field and the new value, e.g. “set the website to acme.com”." };
    return action(`Ready to update ${c.name}. Check and confirm.`, {
      type: "update_client",
      title: `Update ${c.name}`,
      detail: "The client's history keeps the old values.",
      count: 1,
      sample: lines,
      calls: [{ method: "PATCH", path: `/clients/${c.id}`, body }],
    });
  }

  if (answer.tool === "propose_add_note") {
    const c = await oneClient();
    if (!c) return { kind: "clarify", message: "Which client is the note for? Open it, or name it." };
    const content = text(input.content, 5000) ?? "";
    const on = c.spocName ? `${c.spocName} (${c.name})` : c.name;
    return action(content ? `Ready to add a note on ${on}. Check and confirm.` : `What should the note on ${on} say? Type it in the box.`, {
      type: "add_note",
      title: `Add a note on ${on}`,
      detail: "You can edit or delete your own note later on the client's page.",
      count: 1,
      sample: [],
      calls: [{ method: "POST", path: `/clients/${c.id}/notes`, body: { content, ...(c.spocId && { spocId: c.spocId }) } }],
      fields: [{ key: "content", label: "Note", type: "textarea", required: true }],
    });
  }

  if (answer.tool === "propose_schedule_meeting") {
    // the client and the person: the open SPOC, else a SPOC of the open / named client
    let clientId: string | null = null;
    let clientName = "";
    let spoc: { id: string; name: string } | null = null;
    if (page.kind === "spoc" && page.id && input.target !== "named") {
      const s = await prisma.clientSpoc.findFirst({ where: { id: page.id }, select: { id: true, firstName: true, lastName: true, client: { select: { id: true, name: true } } } });
      if (s) {
        spoc = { id: s.id, name: `${s.firstName} ${s.lastName ?? ""}`.trim() };
        clientId = s.client.id;
        clientName = s.client.name;
      }
    } else {
      const c = input.target === "named" ? await oneClient() : page.kind === "client" && page.id ? await oneClient() : null;
      if (c) {
        clientId = c.id;
        clientName = c.name;
        const people = await prisma.clientSpoc.findMany({ where: { clientId: c.id, isActive: true }, select: { id: true, firstName: true, lastName: true }, take: 500 });
        const said = text(input.spocName, 120)?.toLowerCase();
        const words = said ? said.split(/\s+/).filter((w) => w.length > 1) : [];
        const hits = words.length
          ? people.filter((p) => words.every((w) => `${p.firstName} ${p.lastName ?? ""}`.toLowerCase().includes(w)))
          : people.length === 1
            ? people
            : [];
        if (hits.length === 1) spoc = { id: hits[0]!.id, name: `${hits[0]!.firstName} ${hits[0]!.lastName ?? ""}`.trim() };
      }
    }
    const date = dateOf(input.date);
    const time = typeof input.time === "string" && /^([01]?\d|2[0-3]):[0-5]\d$/.test(input.time.trim()) ? input.time.trim().padStart(5, "0") : null;
    const mode = input.mode === "virtual" || input.mode === "offline" ? input.mode : null;
    const about = text(input.about, 300);
    const ours = input.ourPeople ? await people(input.ourPeople) : [];
    const draft: Record<string, unknown> = {
      ...(clientId && { clientId, clientName }),
      ...(spoc && { spocId: spoc.id, spocLabel: spoc.name }),
      ...((date || time) && { when: `${date ?? ""}T${time ?? ""}` }),
      ...(mode && { mode }),
      ...(text(input.link, 500) && { link: text(input.link, 500) }),
      title: about ? about.charAt(0).toUpperCase() + about.slice(1) : spoc ? `Meeting with ${spoc.name}` : "",
      ...(text(input.theirPeople, 500) && { clientNames: text(input.theirPeople, 500) }),
      ...(ours.length && { sfjAttendeeIds: [...new Set([user.id, ...ours.map((p) => p.id)])] }),
    };
    const missing = [
      !spoc && (clientId ? `which person at ${clientName}` : "who you are meeting"),
      !date && "the date",
      !time && "the time",
      !mode && "virtual or in person",
    ].filter((x): x is string => !!x);
    const got = [
      spoc && `with ${spoc.name}${clientName ? ` (${clientName})` : ""}`,
      date && `on ${date}`,
      time && `at ${time}`,
      mode && (mode === "virtual" ? "virtual" : "in person"),
    ].filter(Boolean);
    const optional = `Optional: ${mode === "offline" ? "the place" : "the meeting link"}, who else joins, the category.`;
    return {
      kind: "action",
      message: missing.length
        ? `${got.length ? `Got it — ${got.join(", ")}. ` : ""}To book it I still need ${missing.join(", ")}. ${optional} Fill them in below, or just tell me (e.g. “tomorrow 3 pm, online”).`
        : `Here's the meeting — ${got.join(", ")}. ${optional} Check it and press Book meeting.`,
      proposal: {
        type: "schedule_meeting",
        title: spoc ? `Meeting with ${spoc.name}` : "New meeting",
        detail: "Nothing is booked until you press Book meeting.",
        count: 1,
        sample: [],
        body: {},
        calls: [],
        draft,
        missing,
      },
    };
  }

  if (answer.tool === "propose_create_task") {
    const c = await oneClient();
    if (!c) return { kind: "clarify", message: "Which client is it for? Open it, or name it." };
    const title = text(input.title, 300) ?? "";
    const kind = input.kind === "CALL" ? "CALL" : "TASK";
    const due = dateOf(input.due);
    const tm = typeof input.time === "string" && /^([01]?\d|2[0-3]):[0-5]\d$/.test(input.time.trim()) ? input.time.trim().padStart(5, "0") : null;
    const who = input.assignee ? (await people(input.assignee))[0] : { id: user.id, name: "you" };
    if (!who) return { kind: "clarify", message: "Who should do it? Say a name, or “me”." };
    const on = c.spocName ? `${c.spocName} (${c.name})` : c.name;
    const word = kind === "CALL" ? "call" : "task";
    const gaps = [!title && "what needs doing", !due && input.noDate !== true && "when it is due"].filter(Boolean);
    return action(gaps.length ? `Fill in ${gaps.join(" and ")} below, then confirm.` : `Ready to create a ${word} on ${on}. Check and confirm.`, {
      type: "create_task",
      title: `New ${word}: ${title}`,
      detail: `On ${on} · for ${who.name}`,
      count: 1,
      sample: [],
      calls: [
        {
          method: "POST",
          path: `/clients/${c.id}/tasks`,
          body: { kind, title, ...(due && { dueAt: `${due}T${tm ?? "10:00"}:00+05:30` }), ...(who.id !== user.id && { assigneeId: who.id }), ...(c.spocId && { spocId: c.spocId }) },
        },
      ],
      fields: [
        { key: "title", label: "What needs doing", type: "text", required: true },
        { key: "kind", label: "Kind", type: "select", required: true, options: [{ value: "TASK", label: "Task" }, { value: "CALL", label: "Call to make" }] },
        { key: "dueAt", label: "Due", type: "datetime", hint: "Leave empty only if it has no date" },
      ],
    });
  }

  if (answer.tool === "propose_create_spoc") {
    const c = await oneClient();
    if (!c) return { kind: "clarify", message: "Which client should the SPOC be added to? Open it, or name it." };
    const firstName = text(input.firstName, 100) ?? "";
    const handler = input.handler ? (await people(input.handler))[0] : { id: user.id, name: "you" };
    if (!handler) return { kind: "clarify", message: "Who should handle the new SPOC? Say a name, or “me”." };
    // BU / service line: as said, else what the client's other SPOCs mostly are
    const said = (v: unknown, kind: "business_unit" | "service_line") => {
      const e = byPh(String(v ?? ""));
      return e?.kind === kind && e.value ? { id: e.value, name: e.label } : null;
    };
    // follow the client's other SPOCs only when they all agree — a client worked under KaaS
    // AND CSR is a real choice, and a SPOC filed under the wrong line lands in the wrong queue
    const common = async (col: "businessUnitId" | "serviceLineId") => {
      const g = await prisma.clientSpoc.groupBy({ by: [col], where: { clientId: c.id, isActive: true }, _count: { _all: true }, orderBy: { _count: { [col]: "desc" } } });
      const ids = g.map((r) => r[col] as string);
      return { id: ids.length === 1 ? ids[0]! : null, ids };
    };
    const saidBu = said(input.businessUnit, "business_unit")?.id;
    const saidSl = said(input.serviceLine, "service_line")?.id;
    const [cBu, cSl] = await Promise.all([saidBu ? null : common("businessUnitId"), saidSl ? null : common("serviceLineId")]);
    const buId = saidBu ?? cBu?.id ?? null;
    const slId = saidSl ?? cSl?.id ?? null;
    const [allBus, allSls] = await Promise.all([
      prisma.businessUnit.findMany({ where: { tenantId: user.tenantId, isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
      prisma.serviceLine.findMany({ where: { tenantId: user.tenantId, isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    ]);
    const body: Record<string, unknown> = { clientId: c.id, handlerId: handler.id, firstName, ...(buId && { businessUnitId: buId }), ...(slId && { serviceLineId: slId }) };
    for (const k of ["lastName", "email", "phone", "designation", "department"] as const) {
      const v = text(input[k], 200);
      if (v) body[k] = k === "email" ? v.toLowerCase() : v;
    }
    const name = `${firstName} ${(body.lastName as string | undefined) ?? ""}`.trim();
    const gaps = [!firstName && "the name", !buId && "the business unit", !slId && "the service line"].filter(Boolean);
    return action(gaps.length ? `Fill in ${gaps.join(", ")} below, then confirm.` : `Ready to add ${name} to ${c.name}. Check and confirm.`, {
      type: "create_spoc",
      title: name ? `Add ${name} as a SPOC of ${c.name}` : `Add a SPOC to ${c.name}`,
      detail: "Business unit and service line follow the client's other SPOCs when they all agree, else you pick them.",
      count: 1,
      sample: [`Handler: ${handler.name}`],
      calls: [{ method: "POST", path: "/spocs", body }],
      openAfter: "created",
      fields: [
        { key: "firstName", label: "First name", type: "text", required: true },
        { key: "lastName", label: "Last name", type: "text" },
        { key: "designation", label: "Designation", type: "text" },
        { key: "email", label: "Email", type: "email" },
        { key: "phone", label: "Mobile", type: "tel" },
        { key: "businessUnitId", label: "Business unit", type: "select", required: true, options: allBus.map((b) => ({ value: b.id, label: b.name })) },
        { key: "serviceLineId", label: "Service line", type: "select", required: true, options: allSls.map((l) => ({ value: l.id, label: l.name })) },
      ],
    });
  }

  if (answer.tool === "propose_create_client") {
    const raw = str(input.name, 300);
    const existing = raw ? byPh(raw) : undefined;
    if (existing?.kind === "client") return { kind: "rejected", message: `There is already a client called ${existing.label}. Open it instead of creating a copy.` };
    const name = raw ? unmask(raw).slice(0, 200) : "";
    // what it IS decides its business unit and which fields it gets — never defaulted
    const TYPES = { company: ["COMPANY", "B2B"], government: ["GOVERNMENT", "B2G"], institution: ["INSTITUTION", "B2I"] } as const;
    const type = typeof input.type === "string" && input.type in TYPES ? TYPES[input.type as keyof typeof TYPES] : null;
    // each type sets its business unit too (company → B2B, government → B2G, institution → B2I)
    const typeBus = await prisma.businessUnit.findMany({ where: { tenantId: user.tenantId, name: { in: ["B2B", "B2G", "B2I"] } }, select: { id: true, name: true } });
    const buOf = (n: string) => typeBus.find((b) => b.name === n)?.id;
    const typeOptions = (Object.values(TYPES) as unknown as [string, string][]).map(([et, buName]) => ({
      value: et,
      label: et === "COMPANY" ? "Company (B2B)" : et === "GOVERNMENT" ? "Government body (B2G)" : "College / university (B2I)",
      ...(buOf(buName) && { also: { businessUnitId: buOf(buName) } }),
    }));
    const [entityType, buName] = type ?? [undefined, undefined];
    const bu = buName ? { id: buOf(buName) } : null;
    let website = text(input.website, 300);
    if (website && !/^https?:\/\//i.test(website)) website = `https://${website}`;
    const groupName = text(input.groupName, 150);
    const gaps = [!name && "the name", !type && "what it is (company, government body or college)"].filter(Boolean);
    return action(gaps.length ? `Fill in ${gaps.join(" and ")} below, then confirm.` : `Ready to create the client ${name}. Check and confirm.`, {
      type: "create_client",
      title: name ? `Create the client ${name}` : "Create a client",
      detail: "It starts as a new client. Optional, on its page after: website, SPOCs, the rest of its details.",
      count: 1,
      sample: [],
      calls: [{ method: "POST", path: "/clients", body: { name, ...(entityType && { entityType }), ...(bu?.id && { businessUnitId: bu.id }), ...(website && { website }), ...(groupName && { groupName }) } }],
      openAfter: "created",
      fields: [
        { key: "name", label: "Client name", type: "text", required: true },
        { key: "entityType", label: "What it is", type: "select", required: true, options: typeOptions },
        { key: "website", label: "Website", type: "text", hint: "optional" },
        { key: "groupName", label: "Group", type: "text", hint: "optional — the parent group, if any" },
      ],
    });
  }

  if (answer.tool === "propose_delete_spocs") {
    const list = await spocs();
    if (!list || !list.rows.length) return nothing("SPOCs");
    if (list.total > MAX_DELETES) return tooMany(list.total, "SPOCs", MAX_DELETES);
    return action(`This deletes ${plural(list.total, "SPOC")}. Check the names, then press Delete.`, {
      type: "delete_spocs",
      title: `Delete ${plural(list.total, "SPOC")}`,
      detail: "They are deactivated and go to the Recycle bin — Undo or restore them any time.",
      count: list.total,
      sample: list.rows.slice(0, 8).map((r) => r.name),
      calls: list.rows.map((r) => ({ method: "DELETE" as const, path: `/spocs/${r.id}` })),
      danger: true,
      confirmLabel: `Delete ${plural(list.total, "SPOC")}`,
    });
  }

  if (answer.tool === "propose_delete_clients") {
    const list = await clients();
    if (!list || !list.rows.length) return nothing("clients");
    if (list.total > MAX_DELETES) return tooMany(list.total, "clients", MAX_DELETES);
    return action(`This deletes ${plural(list.total, "client")}. Check the names, then press Delete.`, {
      type: "delete_clients",
      title: `Delete ${plural(list.total, "client")}`,
      detail: "They go to the Recycle bin — Undo or restore them any time.",
      count: list.total,
      sample: list.rows.slice(0, 8).map((r) => r.name),
      calls: list.rows.map((r) => ({ method: "DELETE" as const, path: `/clients/${r.id}` })),
      danger: true,
      confirmLabel: `Delete ${plural(list.total, "client")}`,
    });
  }
  return { kind: "error", message: "I couldn't work that out. Try saying it another way." };
};
