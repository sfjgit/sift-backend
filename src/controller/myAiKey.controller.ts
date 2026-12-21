// File: myAiKey.controller.ts
// Path: src/controller/myAiKey.controller.ts
//
// F1 — 🔑 My Claude key (CASPA ?api=ptpl_key&act=get|save|delete|test): each person may keep their own Claude
// API key; their personalised mails (F3) are written with it before the shared server key. The key is sealed
// at rest and never sent back — only "sk-ant-a...wxyz". Never log it.
//
//   GET    /me/ai-key        { hasOwn, masked, hasShared }
//   PUT    /me/ai-key        { key }   — must start sk-ant-, ≥ 30 characters, no spaces
//   DELETE /me/ai-key
//   POST   /me/ai-key/test   one 5-token call with the saved key

import { Request, Response } from "express";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { ApiError } from "@/utils/httpError";
import { maskKey, open, seal } from "@/utils/secretBox";
import { AI_DEFAULTS } from "@/config/aiDefaults";

/** this person's own key, else null — for the generator (F3); never log the result */
export async function userClaudeKey(userId: string): Promise<string | null> {
  const r = await prisma.userAiKey.findUnique({ where: { userId }, select: { keySealed: true } });
  return r ? open(r.keySealed) : null;
}

const state = async (userId: string, message = "") => {
  const r = await prisma.userAiKey.findUnique({ where: { userId }, select: { masked: true, updatedAt: true } });
  return {
    hasOwn: !!r,
    masked: r?.masked ?? "",
    savedAt: r?.updatedAt ?? null,
    hasShared: !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
    message,
  };
};

export const getMyAiKey = async (req: Request, res: Response) => {
  res.json({ success: true, data: await state(req.user.id) });
};

export const myAiKeyBody = z.object({
  key: z
    .string()
    .trim()
    .refine((k) => k.startsWith("sk-ant-") && k.length >= 30 && !/\s/.test(k), "A Claude API key starts with sk-ant- and has no spaces"),
});
export const saveMyAiKey = async (req: Request, res: Response) => {
  const { key } = req.validatedBody as z.infer<typeof myAiKeyBody>;
  const data = { keySealed: seal(key), masked: maskKey(key) };
  await prisma.userAiKey.upsert({
    where: { userId: req.user.id },
    create: { userId: req.user.id, tenantId: req.user.tenantId, ...data },
    update: data,
  });
  res.json({ success: true, data: await state(req.user.id, "Your Claude key is saved. Your personalised mails now use it.") });
};

export const deleteMyAiKey = async (req: Request, res: Response) => {
  await prisma.userAiKey.deleteMany({ where: { userId: req.user.id } });
  res.json({ success: true, data: await state(req.user.id, "Your Claude key was removed.") });
};

export const testMyAiKey = async (req: Request, res: Response) => {
  const key = await userClaudeKey(req.user.id);
  if (!key) throw ApiError(400, "No Claude key saved yet", "NO_KEY");
  try {
    await new Anthropic({ apiKey: key, timeout: 30000, maxRetries: 0 }).messages.create({
      model: AI_DEFAULTS.model,
      max_tokens: 5,
      messages: [{ role: "user", content: "Hi" }],
    });
  } catch (e) {
    const msg = e instanceof Anthropic.APIError ? `Claude said: ${e.status ?? ""} ${(e.error as { error?: { message?: string } })?.error?.message ?? e.message}` : "Could not reach Claude";
    throw ApiError(400, msg.trim(), "KEY_FAILED");
  }
  res.json({ success: true, data: await state(req.user.id, "Key works.") });
};
