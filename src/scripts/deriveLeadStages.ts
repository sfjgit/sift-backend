// File: deriveLeadStages.ts
// Path: src/scripts/deriveLeadStages.ts
//
// Sets leadStage on SPOCs from the meetings brought in by importCaspaPhase2.ts.
//   npx tsx src/scripts/deriveLeadStages.ts            # dry run
//   npx tsx src/scripts/deriveLeadStages.ts --apply    # write
//
// CASPA has no MQL/SQL column worth importing (tbl_spoc_meeting.mql is null on 608 of 614
// CSR rows, sales_status on 34,317 of 34,382) — the funnel is DERIVED, per the 14 Dec review:
//
//   replied, no meeting  → pre-MQL   (no such stage in our schema yet — left NONE, counted below)
//   a meeting happened   → MQL
//   closed deal          → SQL
//
// "a meeting happened" = MeetingDetail.meetingStatus Completed, or a past-dated meeting that
// was not Cancelled/Rescheduled (CASPA rows are often left on "Meeting Scheduled" after the fact).
// "closed deal" = proposal marked Completed/Closed (not Lost), or the MOU signed.
//
// Only SPOCs still on NONE are moved, so a stage a person set by hand is never overwritten.

import "dotenv/config";
import prisma from "@/utils/prisma/client";
import { runInTenant } from "@/utils/prisma/tenant";

const APPLY = process.argv.includes("--apply");

const CLOSED = /(deal\s*(completed|closed)|closed\s*won)/i;
const LOST = /lost/i;

async function main() {
  const siva = await prisma.user.findUniqueOrThrow({ where: { email: "siva.sarathy@sfjbs.com" }, select: { id: true, tenantId: true } });
  await runInTenant(siva.tenantId, () => run());
}

async function run() {
  const now = Date.now();
  const tasks = await prisma.workTask.findMany({
    where: { kind: "MEETING", spocId: { not: null } },
    select: { spocId: true, dueAt: true, assigneeId: true, meeting: { select: { meetingStatus: true, proposalStatus: true, mouShared: true, revenueAmountRs: true } } },
  });
  console.log(`  ${tasks.length} meetings on ${new Set(tasks.map((t) => t.spocId)).size} SPOCs`);

  type Pick = { stage: "MQL" | "SQL"; at: Date | null; by: string };
  const best = new Map<string, Pick>();
  for (const t of tasks) {
    const st = (t.meeting?.meetingStatus ?? "").toLowerCase();
    const prop = t.meeting?.proposalStatus ?? "";
    const happened =
      st.includes("complet") ||
      (!!t.dueAt && t.dueAt.getTime() < now && !st.includes("cancel") && !st.includes("reschedul"));
    const closed = (CLOSED.test(prop) && !LOST.test(prop)) || t.meeting?.mouShared === true;
    if (!happened && !closed) continue;
    const stage: "MQL" | "SQL" = closed ? "SQL" : "MQL";
    const cur = best.get(t.spocId!);
    // SQL beats MQL; within a stage keep the earliest date (when the lead first qualified)
    if (!cur || (cur.stage === "MQL" && stage === "SQL") || (cur.stage === stage && t.dueAt && cur.at && t.dueAt < cur.at))
      best.set(t.spocId!, { stage, at: t.dueAt, by: t.assigneeId });
  }

  // never overwrite a stage somebody set by hand
  const onNone = new Set(
    (await prisma.clientSpoc.findMany({ where: { id: { in: [...best.keys()] }, leadStage: "NONE" }, select: { id: true } })).map((s) => s.id),
  );
  const todo = [...best.entries()].filter(([id]) => onNone.has(id));
  const mql = todo.filter(([, v]) => v.stage === "MQL");
  const sql = todo.filter(([, v]) => v.stage === "SQL");
  console.log(`  would set MQL on ${mql.length} SPOCs, SQL on ${sql.length}`);
  console.log(`  ${best.size - todo.length} already carry a stage — left alone`);

  // pre-MQL: replied to a campaign but no meeting. No such stage yet — report only.
  const replied = await prisma.clientSpoc.count({
    where: { leadStage: "NONE", campaignRecipients: { some: { status: "REPLIED" } }, tasks: { none: { kind: "MEETING" } } },
  });
  console.log(`  pre-MQL (replied, no meeting): ${replied} — no such stage in the schema yet, left NONE`);

  if (!APPLY) {
    console.log("\nDRY RUN — nothing written");
    return;
  }
  // one statement per chunk rather than a round-trip per SPOC
  const CHUNK = 500;
  for (const [stage, rows] of [["MQL", mql], ["SQL", sql]] as const) {
    for (let i = 0; i < rows.length; i += CHUNK) {
      const slice = rows.slice(i, i + CHUNK);
      await prisma.$transaction(
        slice.map(([id, v]) =>
          prisma.clientSpoc.update({ where: { id }, data: { leadStage: stage, leadStageAt: v.at, leadStageById: v.by } }),
        ),
      );
      console.log(`    ${stage}: ${Math.min(i + CHUNK, rows.length)}/${rows.length}`);
    }
  }
  console.log("\nAPPLIED");
  console.log(`  MQL: ${await prisma.clientSpoc.count({ where: { leadStage: "MQL" } })}`);
  console.log(`  SQL: ${await prisma.clientSpoc.count({ where: { leadStage: "SQL" } })}`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
