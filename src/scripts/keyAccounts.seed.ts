// File: keyAccounts.seed.ts
// Path: src/scripts/keyAccounts.seed.ts
//
// npm run seed:key-accounts — give the key-account views real content.
// The star (ClientKeyAccount / ClientSpoc.keyAccountUserId) was almost unused
// (4 clients, 3 SPOCs), so /key-accounts and every "mine / my team" view read
// empty even though the clients, SPOCs, meetings and money are all there.
//
// This does NOT invent data: it stars accounts that a real person is already
// assigned to (ClientAssignment / ClientSpocAssignment), attributing each star
// to that assignee. Clients that have actually held meetings are starred first,
// so the dashboard's funnel and revenue light up. Idempotent — existing stars
// are kept; pass --dry to only print what it would do.

import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const DRY = process.argv.includes("--dry");

const CLIENT_CAP = 600; // how many clients to star in all
const SPOC_CAP = 600; // how many SPOCs to star in all

async function main() {
  // ---- CLIENT STARS ---------------------------------------------------------
  // who is assigned to each client right now (first active assignment wins)
  const cAssign = await prisma.clientAssignment.findMany({
    where: { endedAt: null },
    select: { clientId: true, userId: true },
    orderBy: { assignedAt: "asc" },
  });
  const holderOf = new Map<string, string>();
  for (const a of cAssign) if (!holderOf.has(a.clientId)) holderOf.set(a.clientId, a.userId);

  // clients that have actually held / booked a meeting — star these first
  const meetingClients = await prisma.client.findMany({
    where: { tasks: { some: { kind: "MEETING" } } },
    select: { id: true },
  });
  const meetingIds = meetingClients.map((c) => c.id);

  // already starred, so we neither double-count nor re-create
  const existing = await prisma.clientKeyAccount.findMany({ select: { clientId: true } });
  const alreadyStarred = new Set(existing.map((e) => e.clientId));

  // build the ordered candidate list: meeting clients (that have a holder), then the rest
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const id of meetingIds)
    if (holderOf.has(id) && !seen.has(id)) (seen.add(id), ordered.push(id));
  for (const id of holderOf.keys()) if (!seen.has(id)) (seen.add(id), ordered.push(id));

  const toStar = ordered.filter((id) => !alreadyStarred.has(id)).slice(0, CLIENT_CAP);
  const clientRows = toStar.map((clientId) => ({ clientId, userId: holderOf.get(clientId)! }));

  console.log(
    `Clients: ${alreadyStarred.size} already starred; ${meetingIds.length} have meetings; ` +
      `starring ${clientRows.length} more (meeting clients first).`
  );
  if (!DRY && clientRows.length)
    await prisma.clientKeyAccount.createMany({ data: clientRows, skipDuplicates: true });

  // ---- SPOC STARS -----------------------------------------------------------
  // active SPOC assignment → that assignee becomes the key-account holder
  const sAssign = await prisma.clientSpocAssignment.findMany({
    where: { endedAt: null, spoc: { keyAccountUserId: null } },
    select: { spocId: true, assignedToId: true },
    orderBy: { assignedAt: "asc" },
    take: SPOC_CAP,
  });
  const spocHolder = new Map<string, string>();
  for (const a of sAssign) if (!spocHolder.has(a.spocId)) spocHolder.set(a.spocId, a.assignedToId);

  console.log(`SPOCs: starring ${spocHolder.size} (from active assignments, currently unstarred).`);
  let done = 0;
  if (!DRY) {
    for (const [spocId, userId] of spocHolder) {
      await prisma.clientSpoc.update({
        where: { id: spocId },
        data: { keyAccountUserId: userId },
      });
      if (++done % 100 === 0) console.log(`  …${done}`);
    }
  }

  // ---- REPORT ---------------------------------------------------------------
  const [clientStars, spocStars] = await Promise.all([
    prisma.clientKeyAccount.count(),
    prisma.clientSpoc.count({ where: { keyAccountUserId: { not: null } } }),
  ]);
  console.log(`\nDone${DRY ? " (dry run)" : ""}. Now ${clientStars} client stars, ${spocStars} SPOC stars.`);
  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
