// Compares the one-pass SQL in coverage.controller against the Prisma queries it
// replaced, across filter combinations. The SQL WHERE has to stay in step with
// spocWhere()/clientWhere(); this is what proves it still is.
//
//   npx tsx src/scripts/verifyCoverage.ts
import prisma from "@/utils/prisma/client";
import { Prisma } from "@prisma/client";

type Case = { name: string; scopeIds: string[] | null; owners: string[] | null; bu?: string | undefined; sl?: string | undefined; search?: string | undefined };

const present = (f: "email" | "phone" | "linkedinUrl"): Prisma.ClientSpocWhereInput => ({
  AND: [{ [f]: { not: null } }, { [f]: { not: "" } }],
});
const absent = (f: "email" | "phone" | "linkedinUrl"): Prisma.ClientSpocWhereInput => ({
  OR: [{ [f]: null }, { [f]: "" }],
});

function prismaWheres(c: Case) {
  const clients: Prisma.ClientWhereInput = {
    deletedAt: null,
    ...(c.scopeIds && {
      OR: [
        { assignments: { some: { userId: { in: c.scopeIds }, endedAt: null } } },
        { createdById: { in: c.scopeIds } },
        { spocs: { some: { handlerId: { in: c.scopeIds } } } },
      ],
    }),
    ...(c.bu && { businessUnitId: c.bu }),
    ...(c.sl && { serviceLines: { some: { serviceLineId: c.sl } } }),
    ...(c.search && { name: { contains: c.search, mode: "insensitive" as const } }),
    ...(c.owners && { assignments: { some: { userId: { in: c.owners }, endedAt: null } } }),
  };
  const spocs: Prisma.ClientSpocWhereInput = {
    ...(c.scopeIds && { handlerId: { in: c.scopeIds } }),
    isActive: true,
    client: clients,
    ...(c.bu && { businessUnitId: c.bu }),
    ...(c.sl && { serviceLineId: c.sl }),
    ...(c.owners && { handlerId: { in: c.owners } }),
  };
  return { clients, spocs };
}

async function viaPrisma(c: Case) {
  const { spocs } = prismaWheres(c);
  const n = (w: Prisma.ClientSpocWhereInput) => prisma.clientSpoc.count({ where: { AND: [spocs, w] } });
  const [total, withEmail, withPhone, withLi, both, anyGap, emailGroups, clientGroups, mql, sql_, cp] =
    await Promise.all([
      prisma.clientSpoc.count({ where: spocs }),
      n(present("email")), n(present("phone")), n(present("linkedinUrl")),
      n({ AND: [present("email"), present("phone")] }),
      n({ OR: [absent("email"), absent("phone"), absent("linkedinUrl")] }),
      prisma.clientSpoc.groupBy({ by: ["email"], where: { AND: [spocs, present("email")] }, _count: true }),
      prisma.clientSpoc.groupBy({ by: ["clientId"], where: spocs, _count: true }),
      n({ leadStage: "MQL" }), n({ leadStage: "SQL" }), n({ callPriority: true }),
    ]);
  return {
    total, with_email: withEmail, with_phone: withPhone, with_li: withLi, both, any_gap: anyGap,
    unique_emails: emailGroups.length, clients_covered: clientGroups.length, mql, sql_, call_priority: cp,
  };
}

async function viaSql(c: Case) {
  const and: Prisma.Sql[] = [Prisma.sql`s."isActive" = true`, Prisma.sql`c."deletedAt" IS NULL`];
  if (c.scopeIds) {
    and.push(Prisma.sql`s."handlerId" = ANY(${c.scopeIds})`);
    and.push(Prisma.sql`(
      EXISTS (SELECT 1 FROM "ClientAssignment" a WHERE a."clientId" = c.id AND a."userId" = ANY(${c.scopeIds}) AND a."endedAt" IS NULL)
      OR c."createdById" = ANY(${c.scopeIds})
      OR EXISTS (SELECT 1 FROM "ClientSpoc" sx WHERE sx."clientId" = c.id AND sx."handlerId" = ANY(${c.scopeIds}))
    )`);
  }
  if (c.owners) {
    and.push(Prisma.sql`s."handlerId" = ANY(${c.owners})`);
    and.push(Prisma.sql`EXISTS (SELECT 1 FROM "ClientAssignment" a WHERE a."clientId" = c.id AND a."userId" = ANY(${c.owners}) AND a."endedAt" IS NULL)`);
  }
  if (c.bu) { and.push(Prisma.sql`s."businessUnitId" = ${c.bu}`); and.push(Prisma.sql`c."businessUnitId" = ${c.bu}`); }
  if (c.sl) {
    and.push(Prisma.sql`s."serviceLineId" = ${c.sl}`);
    and.push(Prisma.sql`EXISTS (SELECT 1 FROM "ClientServiceLine" csl WHERE csl."clientId" = c.id AND csl."serviceLineId" = ${c.sl})`);
  }
  if (c.search) and.push(Prisma.sql`c.name ILIKE ${`%${c.search}%`}`);
  const where = Prisma.join(and, " AND ");
  const rows = await prisma.$queryRaw<Record<string, number>[]>`
    WITH scoped AS (
      SELECT s.email, s.phone, s."linkedinUrl", s."clientId", s."leadStage", s."callPriority"
      FROM "ClientSpoc" s JOIN "Client" c ON c.id = s."clientId" WHERE ${where})
    SELECT (SELECT COUNT(*) FROM scoped)::int AS total,
      (SELECT COUNT(*) FROM scoped WHERE email IS NOT NULL AND email <> '')::int AS with_email,
      (SELECT COUNT(*) FROM scoped WHERE phone IS NOT NULL AND phone <> '')::int AS with_phone,
      (SELECT COUNT(*) FROM scoped WHERE "linkedinUrl" IS NOT NULL AND "linkedinUrl" <> '')::int AS with_li,
      (SELECT COUNT(*) FROM scoped WHERE email IS NOT NULL AND email <> '' AND phone IS NOT NULL AND phone <> '')::int AS both,
      (SELECT COUNT(*) FROM scoped WHERE email IS NULL OR email = '' OR phone IS NULL OR phone = '' OR "linkedinUrl" IS NULL OR "linkedinUrl" = '')::int AS any_gap,
      (SELECT COUNT(DISTINCT email) FROM scoped WHERE email IS NOT NULL AND email <> '')::int AS unique_emails,
      (SELECT COUNT(DISTINCT "clientId") FROM scoped)::int AS clients_covered,
      (SELECT COUNT(*) FROM scoped WHERE "leadStage" = 'MQL')::int AS mql,
      (SELECT COUNT(*) FROM scoped WHERE "leadStage" = 'SQL')::int AS sql_,
      (SELECT COUNT(*) FROM scoped WHERE "callPriority" = true)::int AS call_priority`;
  return rows[0]!;
}

async function main() {
  const users = await prisma.user.findMany({ take: 3, select: { id: true } });
  const bu = await prisma.businessUnit.findFirst({ select: { id: true } });
  const sl = await prisma.serviceLine.findFirst({ select: { id: true } });
  const ids = users.map((u) => u.id);

  const cases: Case[] = [
    { name: "unfiltered (ALL scope, everyone)", scopeIds: null, owners: null },
    { name: "scoped to 3 users", scopeIds: ids, owners: null },
    { name: "owner = one user", scopeIds: null, owners: [ids[0]!] },
    { name: "scoped AND owned", scopeIds: ids, owners: [ids[0]!] },
    { name: "business unit filter", scopeIds: null, owners: null, bu: bu?.id },
    { name: "service line filter", scopeIds: null, owners: null, sl: sl?.id },
    { name: "search 'a'", scopeIds: null, owners: null, search: "a" },
    { name: "bu + search", scopeIds: null, owners: null, bu: bu?.id, search: "ltd" },
  ];

  let bad = 0;
  for (const c of cases) {
    const [a, b] = await Promise.all([viaPrisma(c), viaSql(c)]);
    const keys = Object.keys(a) as (keyof typeof a)[];
    const diffs = keys.filter((k) => a[k] !== (b as Record<string, number>)[k]);
    if (diffs.length) {
      bad++;
      console.log(`MISMATCH  ${c.name}`);
      for (const k of diffs) console.log(`    ${k}: prisma=${a[k]}  sql=${(b as Record<string, number>)[k]}`);
    } else {
      console.log(`ok        ${c.name}  (total=${a.total})`);
    }
  }
  console.log(bad === 0 ? "\nAll cases identical." : `\n${bad} case(s) differ.`);
  await prisma.$disconnect();
  process.exit(bad === 0 ? 0 : 1);
}
void main();
