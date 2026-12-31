// File: ptplWorker.service.ts
// Path: src/services/ai/ptplWorker.service.ts
//
// F3 — runs the personalised-mail queue (PtplJob). CASPA looped ?api=ptpl_generate from the page, one SPOC at
// a time; here the server does it so closing the page doesn't stop it. Every few seconds: claim the oldest
// queued job of each person who has nothing running (one Claude call at a time per person, as CASPA did),
// write the six mails with THAT person's own key (never the shared one — CASPA 3 Dec), and save them to
// PersonalTemplate (E6) so Create & Assign can use them. The job's service line picks the writer (CSR / KaaS). PTPL_WORKER_SECONDS=0 turns it off.

import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { runInTenant } from "@/utils/prisma/tenant";
import { loggers } from "@/utils/logger";
import { userClaudeKey } from "@/controller/myAiKey.controller";
import { writePersonalMails } from "@/services/ai/personalMail.service";
import { KAAS_OFF, kaasMailsOn, writeKaasMails } from "@/services/ai/kaas/write";

/** service line → who writes its mails (TaaS: AI Agent 3, not connected yet) */
const WRITERS: Record<string, typeof writePersonalMails | undefined> = { CSR: writePersonalMails, KaaS: writeKaasMails };
const PARALLEL = 3; // people served at once
let busy = false;

async function runJob(job: { id: string; tenantId: string; userId: string; spocId: string; category: string; model: string; allowMissing: boolean; source: string }) {
  const finish = (data: Prisma.PtplJobUpdateManyMutationInput) =>
    prisma.ptplJob.updateMany({ where: { id: job.id, status: "running" }, data: { finishedAt: new Date(), ...data } });
  try {
    await runInTenant(job.tenantId, async () => {
      const writer = WRITERS[job.category];
      if (!writer || (job.category === "KaaS" && !kaasMailsOn())) {
        await finish({ status: "failed", why: writer ? KAAS_OFF : `${job.category} mails can't be written here yet` });
        return;
      }
      const key = await userClaudeKey(job.userId);
      if (!key) {
        await finish({ status: "failed", why: "No Claude key of your own — add it under 🔑 My Claude key" });
        return;
      }
      const r = await writer({ tenantId: job.tenantId, spocId: job.spocId, apiKey: key, model: job.model, allowMissing: job.allowMissing });
      if (!r.ok) {
        await finish({ status: "skipped", why: r.why.slice(0, 500), costUsd: r.costUsd });
        return;
      }
      const spoc = await prisma.clientSpoc.findUnique({ where: { id: job.spocId }, select: { clientId: true } });
      if (!spoc) {
        await finish({ status: "skipped", why: "SPOC no longer exists", costUsd: r.costUsd });
        return;
      }
      const data = {
        stages: r.stages as unknown as Prisma.InputJsonValue,
        firstSubject: r.stages.find((s) => s.stage === "FRESH")?.subject ?? null,
        model: r.model,
        angle: r.angle,
        flags: r.flags,
        auto: job.source === "auto-campaign",
        costUsd: r.costUsd,
        createdById: job.userId,
      };
      await prisma.personalTemplate.upsert({
        where: { spocId_category: { spocId: job.spocId, category: job.category } },
        create: { spocId: job.spocId, clientId: spoc.clientId, category: job.category, ...data },
        update: data,
      });
      await finish({ status: "done", costUsd: r.costUsd, attempts: r.attempts, why: r.flags.length ? r.flags.join("; ").slice(0, 500) : null });
    });
  } catch (e) {
    // never put the error's request details (could carry headers) in the job — the message only
    await finish({ status: "failed", why: ((e as Error).message || "Failed").slice(0, 300) }).catch(() => undefined);
    loggers.error(`Personalised-mail job ${job.id} failed`, (e as Error).message);
  }
}

async function tick() {
  if (busy) return;
  busy = true;
  try {
    const running = await prisma.ptplJob.findMany({ where: { status: "running" }, select: { userId: true }, distinct: ["userId"] });
    const taken = new Set(running.map((r) => r.userId));
    if (taken.size >= PARALLEL) return;
    const next = await prisma.ptplJob.findMany({
      where: { status: "queued", userId: { notIn: [...taken] } },
      orderBy: { createdAt: "asc" },
      distinct: ["userId"],
      take: PARALLEL - taken.size,
    });
    for (const j of next) {
      // claim it — another tick (or another process) may have
      const c = await prisma.ptplJob.updateMany({ where: { id: j.id, status: "queued" }, data: { status: "running", startedAt: new Date() } });
      if (c.count) void runJob(j);
    }
  } catch (e) {
    loggers.error("Personalised-mail queue tick failed", (e as Error).message);
  } finally {
    busy = false;
  }
}

export const startPtplWorker = async () => {
  const seconds = Number(process.env.PTPL_WORKER_SECONDS ?? 5);
  if (!seconds) {
    loggers.info("Personalised-mail worker disabled (PTPL_WORKER_SECONDS=0)");
    return;
  }
  // a restart drops what was running: put it back in the queue
  await prisma.ptplJob.updateMany({ where: { status: "running" }, data: { status: "queued", startedAt: null } }).catch(() => undefined);
  const timer = setInterval(() => void tick(), seconds * 1000);
  timer.unref();
  loggers.info(`Personalised-mail worker every ${seconds}s`);
};
