// File: createOpsExecRole.ts
// Path: src/scripts/createOpsExecRole.ts
//
// One-off (25 Nov 2026): the "Operations Executive" role — Varsh, who does the admin work end to end
// (users, assignments, handovers, data). Every permission, company-wide (ALL) for scoped ones. A normal
// role: admins can trim it in Roles & access. Re-running only adds permissions it lacks.
//   npx tsx src/scripts/createOpsExecRole.ts [--apply]

import "dotenv/config";
import prisma from "@/utils/prisma/client";
import { ALL_PERMISSION_KEYS, isScopedAction } from "@/config/permissions.registry";

const APPLY = process.argv.includes("--apply");
(async () => {
  const siva = await prisma.user.findUniqueOrThrow({ where: { email: "siva.sarathy@sfjbs.com" }, select: { tenantId: true } });
  let role = await prisma.role.findFirst({ where: { tenantId: siva.tenantId, name: "Operations Executive" } });
  console.log(role ? "role exists" : "role will be created", `· ${ALL_PERMISSION_KEYS.length} permissions`);
  if (!APPLY) return process.exit(0);
  role ??= await prisma.role.create({
    data: { tenantId: siva.tenantId, name: "Operations Executive", description: "Operations Executive (OE): admin work end to end — users, assignments, handovers, data." },
  });
  const have = new Set((await prisma.rolePermission.findMany({ where: { roleId: role.id }, select: { permissionKey: true } })).map((p) => p.permissionKey));
  const add = ALL_PERMISSION_KEYS.filter((k) => !have.has(k));
  await prisma.rolePermission.createMany({
    data: add.map((k) => ({ roleId: role!.id, permissionKey: k, scope: isScopedAction(k) ? "ALL" : "OWN" })),
  });
  console.log(`role ${role.id} · added ${add.length} permissions`);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
