// File: e2eUser.ts
// Path: src/scripts/e2eUser.ts
//
// The account the browser tests sign in as. A dedicated one, because end-to-end tests
// should never run as a real person: they click things, and anything they change would
// land in someone's name and in their audit trail.
//
// Super Admin so the whole app is reachable in one pass. It is marked, it is easy to
// find, and --remove deletes it. Create it on a DEV database, never on production.
//
//   npx tsx src/scripts/e2eUser.ts            # create, or reset the password
//   npx tsx src/scripts/e2eUser.ts --remove   # delete it
//
// The password comes from E2E_PASSWORD, or is generated and printed once.

import "dotenv/config";
import crypto from "node:crypto";
import bcrypt from "bcrypt";
import prisma from "@/utils/prisma/client";

const EMAIL = "e2e.robot@sfjbs.test";

async function main() {
  if (process.argv.includes("--remove")) {
    const gone = await prisma.user.deleteMany({ where: { email: EMAIL } });
    console.log(gone.count ? `Removed ${EMAIL}` : `${EMAIL} was not there`);
    return;
  }

  const tenant = await prisma.tenant.findFirstOrThrow({ select: { id: true, name: true } });
  const role = await prisma.role.findFirstOrThrow({
    where: { tenantId: tenant.id, name: "Super Admin" },
    select: { id: true },
  });

  const password = process.env.E2E_PASSWORD || `E2e-${crypto.randomBytes(12).toString("base64url")}`;
  const passwordHash = await bcrypt.hash(password, 10);

  const user = await prisma.user.upsert({
    where: { email: EMAIL },
    update: { passwordHash, isActive: true },
    create: {
      email: EMAIL,
      tenantId: tenant.id,
      roleId: role.id,
      firstName: "E2E",
      lastName: "Robot",
      displayName: "E2E Robot",
      isActive: true,
      isSuperAdmin: true,
      passwordHash,
    },
  });

  console.log(`\nTest account ready on tenant "${tenant.name}"`);
  console.log(`  id       ${user.id}`);
  console.log(`  email    ${EMAIL}`);
  console.log(`  password ${password}`);
  console.log(`\nPut these in crm/.env.e2e as E2E_EMAIL / E2E_PASSWORD (gitignored).`);
  console.log(`Delete it later with: npx tsx src/scripts/e2eUser.ts --remove`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
