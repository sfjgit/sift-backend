// File: guide.service.ts
// Path: src/services/ai/guide.service.ts
//
// "Ask Disha" — the in-app guide answers how-to / KT / onboarding questions (25 Nov 2026).
//   • knowledge = docs/guideKnowledge.ts + the help center's published FAQs (cached system prompt);
//   • the model can only answer through one tool (say / steps / don'ts / links) — never reads business data;
//   • counted under its own usage mode GUIDE (day / week / month limits, checked by the route's aiQuota);
//   • monthly budget used up, or no AI key → a free FAQ search answers instead (and says so).

import prisma from "@/utils/prisma/client";
import type { AuthUser } from "@/types/express";
import { GUIDE_KNOWLEDGE } from "@/docs/guideKnowledge";
import { LlmError, llm, type LlmTool } from "@/services/ai/llm.service";
import { logAi } from "@/services/ai/audit.service";
import { budgetState, checkBudgetAlerts } from "@/services/ai/cost.service";
import { aiKillSwitchOn, llmConfigured } from "@/services/ai/settings.service";
import { quotaState } from "@/services/ai/quota.service";

export interface GuideAnswer {
  /** what Disha says (spoken aloud) */
  say: string;
  steps: string[];
  dont: string[];
  links: { label: string; href: string }[];
  /** "ai" = the model answered; "faq" = the free search (limit / budget / no AI) */
  source: "ai" | "faq";
  note?: string;
}

const ANSWER_TOOL: LlmTool = {
  name: "answer",
  description: "Answer the user's question about using the CRM.",
  input_schema: {
    type: "object",
    properties: {
      say: { type: "string", description: "Friendly spoken answer, at most 70 words, plain text, no markdown" },
      steps: { type: "array", items: { type: "string" }, description: "Up to 6 short steps to do it (empty when not a how-to)" },
      dont: { type: "array", items: { type: "string" }, description: "Up to 3 things NOT to do (empty when none apply)" },
      links: {
        type: "array",
        description: "Up to 3 pages to open, only paths that exist in the knowledge (e.g. /clients, /spocs, /dashboard?tab=today)",
        items: {
          type: "object",
          properties: { label: { type: "string" }, href: { type: "string" } },
          required: ["label", "href"],
          additionalProperties: false,
        },
      },
    },
    required: ["say", "steps", "dont", "links"],
    additionalProperties: false,
  },
};

const SYSTEM = (faqs: string) => `You are Disha, the friendly guide inside SFJBS CRM (a sales CRM). You help people learn the
app: what a page is for, how to do a task, what not to do, and onboarding / knowledge transfer about how the team works.
Answer only from the knowledge below. If it isn't covered, say so honestly and suggest Support tickets or the Help center.
Never invent pages, buttons or numbers. You cannot see or change any data; you only explain. Be warm, short and concrete.
Always answer with the "answer" tool.

${GUIDE_KNOWLEDGE}

# Help center FAQs
${faqs || "(none yet)"}`;

let faqCache: { at: number; text: string; rows: { q: string; a: string; module: string | null }[] } | null = null;
const loadFaqs = async () => {
  if (faqCache && Date.now() - faqCache.at < 10 * 60_000) return faqCache;
  const rows = (await prisma.faq.findMany({
    where: { isPublished: true },
    select: { question: true, answer: true, module: true },
    orderBy: [{ category: "asc" }, { order: "asc" }],
    take: 120,
  })).map((f) => ({ q: f.question, a: f.answer, module: f.module }));
  let text = "";
  for (const r of rows) {
    const add = `Q: ${r.q}\nA: ${r.a.replace(/\s+/g, " ").slice(0, 600)}\n\n`;
    if (text.length + add.length > 14_000) break;
    text += add;
  }
  faqCache = { at: Date.now(), text, rows };
  return faqCache;
};

/** the free answer: the FAQs whose words match the question best */
const faqAnswer = async (question: string, page: string, note: string): Promise<GuideAnswer> => {
  const { rows } = await loadFaqs();
  const words = question.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  const area = page.split("/")[1] ?? "";
  const scored = rows
    .map((r) => {
      const hay = `${r.q} ${r.a}`.toLowerCase();
      const score = words.reduce((n, w) => n + (hay.includes(w) ? 1 : 0), 0) + (r.module && area.startsWith(r.module) ? 0.5 : 0);
      return { r, score };
    })
    .filter((x) => x.score >= 1)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  if (!scored.length) {
    return { say: `${note} I couldn't find this in the help center — try different words, or raise a support ticket.`, steps: [], dont: [], links: [{ label: "Help center", href: "/help" }, { label: "Support tickets", href: "/support" }], source: "faq", note };
  }
  const best = scored[0]!.r;
  return {
    say: `${note} From the help center — ${best.q}: ${best.a.replace(/[*`]/g, "").replace(/\s+/g, " ").slice(0, 320)}`,
    steps: scored.slice(1).map((x) => `Also see: ${x.r.q}`),
    dont: [],
    links: [{ label: "Help center", href: "/help" }],
    source: "faq",
    note,
  };
};

const str = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : "");
const list = (v: unknown, max: number, n: number) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, max).map((x: string) => x.slice(0, n)) : []);

export async function askGuide(user: AuthUser, body: { question: string; page: string }): Promise<GuideAnswer> {
  const startedAt = Date.now();
  const page = body.page.slice(0, 120);
  if (!llmConfigured() || aiKillSwitchOn()) return faqAnswer(body.question, page, "My AI part is switched off right now, so:");
  const budget = await budgetState();
  if (budget.exhausted) {
    await logAi({ user, mode: "GUIDE", usageMode: "GUIDE", input: body.question, tier: "fallback", outcome: "budget_exhausted", startedAt });
    return faqAnswer(body.question, page, "The AI budget for this month is used up, so:");
  }
  const { text } = await loadFaqs();
  const role = user.roleId ? (await prisma.role.findUnique({ where: { id: user.roleId }, select: { name: true } }))?.name : null;
  try {
    const res = await llm().call({
      system: SYSTEM(text),
      user: `I am ${user.firstName ?? "a user"}${role ? ` (role: ${role})` : ""}, on the page ${page}.\nQuestion: ${body.question}`,
      tools: [ANSWER_TOOL],
    });
    const i = (res.input ?? {}) as Record<string, unknown>;
    const links = (Array.isArray(i.links) ? i.links : [])
      .filter((l): l is { label: string; href: string } => !!l && typeof l === "object" && typeof (l as { href?: unknown }).href === "string")
      .filter((l) => l.href.startsWith("/") && !l.href.startsWith("//"))
      .slice(0, 3)
      .map((l) => ({ label: str(l.label, 40) || l.href, href: l.href.slice(0, 120) }));
    await logAi({ user, mode: "GUIDE", usageMode: "GUIDE", input: body.question, tier: "llm", outcome: "success", countsToQuota: true, model: res.model, usage: res.usage, startedAt });
    void checkBudgetAlerts();
    return { say: str(i.say, 700) || "Here's what I found.", steps: list(i.steps, 6, 200), dont: list(i.dont, 3, 200), links, source: "ai" };
  } catch (e) {
    const err = e instanceof LlmError ? e : null;
    await logAi({ user, mode: "GUIDE", usageMode: "GUIDE", input: body.question, tier: "llm", outcome: "error", countsToQuota: !!err?.usage, model: err?.model ?? null, usage: err?.usage ?? null, startedAt });
    return faqAnswer(body.question, page, "I couldn't reach my AI just now, so:");
  }
}

/** questions left (today / this week / this month — the tightest one) */
export const guideQuota = (user: AuthUser) => quotaState(user, "GUIDE");
