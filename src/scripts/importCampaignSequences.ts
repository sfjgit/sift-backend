// File: importCampaignSequences.ts
// Path: src/scripts/importCampaignSequences.ts
//
// Fills in the mails behind the campaigns that importCaspaPhase2.ts brought in.
//   npx tsx src/scripts/importCampaignSequences.ts            # dry run
//   npx tsx src/scripts/importCampaignSequences.ts --apply    # write
//
// Pass 2 imported who was sent what and what came back, but not the mail itself, so every
// campaign read "0 stages" with an empty audience. CASPA keeps the copy on every recipient
// row of tbl_campaign_log (fm_sub/fm_body for the first mail, fu1..fu5 for the follow-ups),
// repeated per recipient; the extract takes one representative row per campaign.
//
// It also replaces the placeholder audience {} with what the campaign was actually built from,
// so the detail page says where the recipients came from instead of showing an empty object.

import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import prisma from "@/utils/prisma/client";
import { runInTenant } from "@/utils/prisma/tenant";

const APPLY = process.argv.includes("--apply");
const DIR = path.resolve(__dirname, "../../data-import");
const { seqs } = JSON.parse(fs.readFileSync(path.join(DIR, "normalized/campaign-sequences.json"), "utf8")) as {
  seqs: { campaignName: string; campaignNo: string | null; templateName: string | null; messages: { stage: string; subject: string | null; body: string }[] }[];
};

const count: Record<string, number> = {};
const bump = (k: string, n = 1) => (count[k] = (count[k] ?? 0) + n);

async function main() {
  const siva = await prisma.user.findUniqueOrThrow({ where: { email: "siva.sarathy@sfjbs.com" }, select: { tenantId: true } });
  await runInTenant(siva.tenantId, () => run());
}

async function run() {
  const campaigns = await prisma.campaign.findMany({
    where: { channel: "EMAIL" },
    select: { id: true, name: true, campaignNo: true, audience: true, _count: { select: { messages: true, recipients: true } } },
  });
  const byKey = new Map(campaigns.map((c) => [`${c.name}|${c.campaignNo ?? ""}`, c]));
  console.log(`  ${campaigns.length} email campaigns in the CRM, ${seqs.length} sequences from CASPA`);

  const rows: { campaignId: string; stage: string; subject: string | null; body: string }[] = [];
  const audience: { id: string; data: Record<string, unknown> }[] = [];
  for (const s of seqs) {
    const c = byKey.get(`${s.campaignName}|${s.campaignNo ?? ""}`);
    if (!c) { bump("sequences skipped (campaign not in CRM)"); continue; }
    if (c._count.messages) { bump("campaigns that already have their mails"); continue; }
    for (const m of s.messages) {
      if (!m.body) continue;
      rows.push({ campaignId: c.id, stage: m.stage, subject: m.subject, body: m.body });
      bump(`mails added (${m.stage.toLowerCase()})`);
    }
    bump("campaigns given their sequence");
    // the placeholder {} says nothing on the detail page — record what it was really built from
    const cur = (c.audience ?? {}) as Record<string, unknown>;
    if (!cur || Object.keys(cur).length === 0)
      audience.push({
        id: c.id,
        data: { source: "CASPA import", campaignNo: s.campaignNo, templateName: s.templateName, recipients: c._count.recipients, stages: s.messages.length },
      });
  }

  console.log(`  ${rows.length} mails to write across ${new Set(rows.map((r) => r.campaignId)).size} campaigns`);
  console.log(`  ${audience.length} campaigns to get a real audience note`);

  if (APPLY) {
    const CHUNK = 500;
    for (let i = 0; i < rows.length; i += CHUNK) {
      await prisma.campaignMessage.createMany({ data: rows.slice(i, i + CHUNK) as never, skipDuplicates: true });
      console.log(`    mails: ${Math.min(i + CHUNK, rows.length)}/${rows.length}`);
    }
    for (let i = 0; i < audience.length; i += 50) {
      await prisma.$transaction(audience.slice(i, i + 50).map((a) => prisma.campaign.update({ where: { id: a.id }, data: { audience: a.data as never } })));
    }
    console.log(`    audience notes: ${audience.length}/${audience.length}`);
  }

  console.log(`\n${APPLY ? "APPLIED" : "DRY RUN — nothing written"}`);
  for (const [k, v] of Object.entries(count).sort()) console.log(`  ${String(v).padStart(6)}  ${k}`);
  if (APPLY) console.log(`  campaigns now carrying mails: ${await prisma.campaign.count({ where: { messages: { some: {} } } })}`);
  void crypto;
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
