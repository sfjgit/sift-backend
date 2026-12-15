// File: nameLegacyUsers.ts
// Path: src/scripts/nameLegacyUsers.ts
//
// Gives the placeholder owner accounts their real names.
//   npx tsx src/scripts/nameLegacyUsers.ts            # dry run
//   npx tsx src/scripts/nameLegacyUsers.ts --apply    # write
//
// Pass 1 created "Legacy user 4289" style accounts for CASPA owners that were not in the CRM
// yet, so assignments and campaigns kept their owner. Pass 2 then imported the real people from
// CASPA's admin table — but skipped any CASPA id already present, which those placeholders had
// taken. The result is real work shown as owned by "Legacy user 4289".
//
// This matches the placeholders back to the admin row by CASPA id and fills in the real name and
// email, so the CRM shows a person. No password is copied: the account keeps the random hash it
// was created with, so signing in still needs a deliberate reset.

import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import prisma from "@/utils/prisma/client";
import { runInTenant } from "@/utils/prisma/tenant";

const APPLY = process.argv.includes("--apply");
const DIR = path.resolve(__dirname, "../../data-import");
const P = JSON.parse(fs.readFileSync(path.join(DIR, "normalized/phase2.json"), "utf8")) as { users: any[] };

async function main() {
  const siva = await prisma.user.findUniqueOrThrow({ where: { email: "siva.sarathy@sfjbs.com" }, select: { tenantId: true } });
  await runInTenant(siva.tenantId, () => run());
}

async function run() {
  const byLegacy = new Map<number, any>(P.users.map((u) => [u.legacyId, u]));
  const placeholders = await prisma.user.findMany({
    where: { email: { endsWith: "@legacy.sfjbs.invalid" }, legacyCaspaId: { not: null } },
    select: { id: true, email: true, firstName: true, lastName: true, legacyCaspaId: true },
  });
  const taken = new Set((await prisma.user.findMany({ select: { email: true } })).map((u) => u.email.toLowerCase()));

  let named = 0;
  let noMatch = 0;
  let clash = 0;
  for (const p of placeholders) {
    const real = byLegacy.get(p.legacyCaspaId!);
    if (!real || !real.fullName) { noMatch++; continue; }
    const [first, ...rest] = String(real.fullName).split(/\s+/).filter(Boolean);
    const data: Record<string, unknown> = { firstName: first || "Unknown", lastName: rest.join(" ") || "-", isActive: !!real.active };
    // take the real email only when nothing else holds it
    if (real.email && !taken.has(real.email)) {
      data.email = real.email;
      taken.delete(p.email.toLowerCase());
      taken.add(real.email);
    } else if (real.email) clash++;
    named++;
    console.log(`  ${p.legacyCaspaId}  ${p.firstName} ${p.lastName}  →  ${data.firstName} ${data.lastName}${data.email ? `  <${data.email}>` : "  (kept legacy email — taken)"}`);
    if (APPLY) await prisma.user.update({ where: { id: p.id }, data });
  }

  console.log(`\n${APPLY ? "APPLIED" : "DRY RUN — nothing written"}`);
  console.log(`  ${placeholders.length} placeholder accounts`);
  console.log(`  ${named} given a real name`);
  console.log(`  ${clash} kept their legacy email (a real account already holds theirs)`);
  console.log(`  ${noMatch} had no admin row in CASPA — left as they are`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
