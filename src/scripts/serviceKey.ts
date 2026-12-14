// File: serviceKey.ts
// Path: src/scripts/serviceKey.ts
//
// Create an external service and mint its inbound key (X-Service-Key), or rotate an existing one.
// The admin API can only ROTATE a key on a service that already exists (POST /integrations/:id/
// rotate-key) — there is no create path — so a brand-new integration like n8n starts here.
//
// The key is shown ONCE and never stored: the CRM keeps only sha256(key) in
// ExternalService.inboundKeyHash. If it is lost, rotate and hand over the new one.
//
//   npx tsx src/scripts/serviceKey.ts --code N8N_CAMPAIGNS --name "n8n campaign runner" \
//     --scopes campaigns:read,campaigns:write
//   npx tsx src/scripts/serviceKey.ts --code N8N_CAMPAIGNS --rotate   # new key, same scopes
//   npx tsx src/scripts/serviceKey.ts --list

import "dotenv/config";
import crypto from "node:crypto";
import prisma from "@/utils/prisma/client";
import { hashServiceKey } from "@/middleware/serviceAuth";

const arg = (flag: string) => {
  const i = process.argv.indexOf(flag);
  return i === -1 ? undefined : process.argv[i + 1];
};
const has = (flag: string) => process.argv.includes(flag);

const mint = () => `svc_${crypto.randomBytes(32).toString("base64url")}`;

async function list() {
  const rows = await prisma.externalService.findMany({
    orderBy: { code: "asc" },
    select: { code: true, name: true, scopes: true, isActive: true, lastUsedAt: true, inboundKeyHash: true },
  });
  console.table(
    rows.map((r) => ({
      code: r.code,
      name: r.name,
      scopes: r.scopes.join(" "),
      active: r.isActive,
      key: r.inboundKeyHash ? "set" : "(none)",
      lastUsed: r.lastUsedAt?.toISOString().slice(0, 16) ?? "never",
    })),
  );
}

async function main() {
  if (has("--list")) return list();

  const code = arg("--code");
  if (!code) throw new Error("--code is required (e.g. --code N8N_CAMPAIGNS)");

  const existing = await prisma.externalService.findUnique({ where: { code } });
  const scopes = (arg("--scopes") ?? "").split(",").map((s) => s.trim()).filter(Boolean);

  if (existing && !has("--rotate") && !scopes.length) {
    console.log(`Service ${code} already exists. Pass --rotate for a new key, or --scopes to change its scopes.`);
    return;
  }
  if (!existing && !scopes.length) throw new Error("--scopes is required when creating a service");

  const key = mint();
  const data = {
    name: arg("--name") ?? existing?.name ?? code,
    inboundKeyHash: hashServiceKey(key),
    isActive: true,
    ...(scopes.length ? { scopes } : {}),
  };

  const svc = existing
    ? await prisma.externalService.update({ where: { code }, data })
    : await prisma.externalService.create({ data: { code, ...data, scopes: scopes } });

  console.log(`\n${existing ? "Rotated" : "Created"}: ${svc.code} — ${svc.name}`);
  console.log(`Scopes: ${svc.scopes.join(", ")}`);
  console.log(`\n  X-Service-Key: ${key}\n`);
  console.log("Shown once — the CRM stores only its hash. Send it over something private, never in git.");
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
