// File: spocContact.service.ts
// Path: src/services/spocContact.service.ts
//
// The ONE set of SPOC rules every way in uses — web, engines, imports (25 Nov 2026):
//   findSameSpoc   is this the same human at this client? same email → same mobile → same name
//                  (only when it doesn't bring a different email). Designation is never proof.
//   addContacts    every email / phone / LinkedIn is its own PersonContact row — an extra value is
//                  added, never dropped. (Values saved on a SPOC are added by a database trigger.)
//   setContactStatus  mark one value good / risky / WRONG; a wrong MAIN value is replaced on the SPOC
//                  by the next working one of the person — the SPOC itself stays active.
//   mergeSpocs     two rows that are one person at one client → one SPOC; notes, tasks, timeline,
//                  handler history, outreach, runs and contacts move over; the other row is
//                  deactivated (kept), nothing deleted.

import { Prisma, type ContactKind, type ContactStatus } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { phoneKey } from "@/services/person.service";
import { logClientActivity } from "@/services/clientActivity.service";
import { ApiError } from "@/utils/httpError";

type Db = Prisma.TransactionClient | typeof prisma;

// ── matching ────────────────────────────────────────────────────────────────

const SPOC_PHONES = ["phone", "phone2", "phone3"] as const;

/** the SPOC at this client that is the same human, or null */
export async function findSameSpoc(
  db: Db,
  clientId: string,
  who: { email?: string | null; phones?: (string | null | undefined)[]; nameKey: string },
  opts: { activeOnly?: boolean } = {},
) {
  const active = opts.activeOnly ? { isActive: true } : {};
  const email = who.email?.trim().toLowerCase() || null;
  if (email) {
    const byEmail = await db.clientSpoc.findFirst({ where: { clientId, email: { equals: email, mode: "insensitive" }, ...active } });
    if (byEmail) return byEmail;
    // an extra email of a SPOC here (contact list)
    const c = await db.personContact.findFirst({
      where: { kind: "EMAIL", valueKey: email, spoc: { clientId, ...active } },
      select: { spocId: true },
    });
    if (c?.spocId) return db.clientSpoc.findUnique({ where: { id: c.spocId } });
  }
  const keys = [...new Set((who.phones ?? []).map(phoneKey).filter((k): k is string => !!k))];
  if (keys.length) {
    const c = await db.personContact.findFirst({
      where: { kind: "PHONE", valueKey: { in: keys }, spoc: { clientId, ...active } },
      select: { spocId: true },
    });
    if (c?.spocId) {
      const s = await db.clientSpoc.findUnique({ where: { id: c.spocId } });
      // a shared office line is not proof: the name must match too
      if (s && s.nameKey === who.nameKey) return s;
    }
  }
  const byName = await db.clientSpoc.findMany({ where: { clientId, nameKey: who.nameKey, ...active }, orderBy: { createdAt: "asc" } });
  for (const s of byName) {
    if (!email || !s.email) return s;
    // same name but both have different emails → two people (unless that email is already one of theirs)
    if (s.personId && (await db.personContact.count({ where: { personId: s.personId, kind: "EMAIL", valueKey: email } }))) return s;
  }
  return null;
}

// ── contacts ────────────────────────────────────────────────────────────────

export type ContactInput = { kind: ContactKind; value: string | null | undefined; status?: ContactStatus | undefined; note?: string | null | undefined };

/** add values to a person's contact list (existing ones are left as they are; a known status beats unverified) */
export async function addContacts(
  db: Db,
  spoc: { id: string; tenantId: string; personId: string | null },
  items: ContactInput[],
  meta: { source?: string | null; userId?: string | null } = {},
) {
  if (!spoc.personId) return 0;
  let n = 0;
  for (const it of items) {
    if (!it.value?.trim()) continue;
    await db.$executeRaw`SELECT crm_add_contact(${spoc.tenantId}, ${spoc.personId}, ${spoc.id}, ${it.kind}::"ContactKind", ${it.value.trim()}, ${it.status ?? "UNVERIFIED"}::"ContactStatus", ${meta.source ?? null}, ${meta.userId ?? null})`;
    if (it.note) {
      await db.personContact.updateMany({
        where: { personId: spoc.personId, kind: it.kind, value: it.value.trim(), note: null },
        data: { note: it.note },
      });
    }
    n++;
  }
  return n;
}

const CONTACT_SELECT = {
  id: true, kind: true, value: true, status: true, source: true, note: true, statusAt: true, createdAt: true,
  spoc: { select: { id: true, client: { select: { id: true, name: true } } } },
} as const;

/** a SPOC's contact list: everything known for the person, the SPOC's main values marked */
export async function spocContacts(spocId: string) {
  const s = await prisma.clientSpoc.findUnique({ where: { id: spocId }, select: { personId: true, email: true, phone: true, phone2: true, phone3: true, linkedinUrl: true } });
  if (!s?.personId) return [];
  const rows = await prisma.personContact.findMany({ where: { personId: s.personId }, select: CONTACT_SELECT, orderBy: [{ kind: "asc" }, { createdAt: "asc" }] });
  const main = new Set(
    [s.email?.trim().toLowerCase(), ...SPOC_PHONES.map((k) => phoneKey(s[k])), s.linkedinUrl?.trim()].filter(Boolean) as string[],
  );
  return rows.map((r) => ({
    ...r,
    foundAt: r.spoc?.client ?? null,
    spoc: undefined,
    isMain: r.kind === "EMAIL" ? main.has(r.value.toLowerCase()) : r.kind === "PHONE" ? main.has(phoneKey(r.value) ?? "") : main.has(r.value),
  }));
}

/** mark one value good / risky / wrong (work action, like call status) */
export async function setContactStatus(contactId: string, status: ContactStatus, user: { id: string }, note?: string | null) {
  const c = await prisma.personContact.findUnique({ where: { id: contactId } });
  if (!c) throw ApiError(404, "Contact not found", "NOT_FOUND");
  return prisma.$transaction(async (tx) => {
    const row = await tx.personContact.update({
      where: { id: contactId },
      data: { status, statusById: user.id, statusAt: new Date(), ...(note !== undefined && { note }) },
    });
    if (status !== "WRONG" || c.kind === "LINKEDIN") return { contact: row, replacedOn: 0 };
    // a wrong MAIN value: the person's next working one becomes main on every SPOC that shows it
    // next working value: good first, then risky, then unverified (oldest first)
    let better: { value: string; valueKey: string } | null = null;
    for (const st of ["GOOD", "RISKY", "UNVERIFIED"] as const) {
      better ??= await tx.personContact.findFirst({ where: { personId: c.personId, kind: c.kind, status: st, id: { not: c.id } }, orderBy: { createdAt: "asc" } });
    }
    const spocs = await tx.clientSpoc.findMany({ where: { personId: c.personId }, select: { id: true, clientId: true, email: true, phone: true, phone2: true, phone3: true } });
    let replacedOn = 0;
    for (const s of spocs) {
      if (c.kind === "EMAIL" && s.email?.toLowerCase() === c.valueKey) {
        await tx.clientSpoc.update({ where: { id: s.id }, data: { email: better?.value ?? null, emailStatus: "UNVERIFIED" } });
        replacedOn++;
      } else if (c.kind === "PHONE") {
        if (!SPOC_PHONES.some((k) => phoneKey(s[k]) === c.valueKey)) continue;
        // the wrong number leaves the slots; the others move up (phone = main), the next working one fills in
        const left = SPOC_PHONES.map((k) => s[k]).filter((x): x is string => !!x && phoneKey(x) !== c.valueKey);
        if (better && !left.some((x) => phoneKey(x) === better!.valueKey)) left.push(better.value);
        await tx.clientSpoc.update({ where: { id: s.id }, data: { phone: left[0] ?? null, phone2: left[1] ?? null, phone3: left[2] ?? null } });
        replacedOn++;
      } else continue;
      await logClientActivity(tx, {
        clientId: s.clientId, spocId: s.id, actorId: user.id, type: "SPOC_UPDATED",
        summary: `Marked ${c.kind === "EMAIL" ? "email" : "phone"} ${c.value} wrong${better ? ` — main now ${better.value}` : ""}`,
      });
    }
    return { contact: row, replacedOn };
  });
}

// ── merge ───────────────────────────────────────────────────────────────────

const FILL_FIELDS = [
  "lastName", "email", "phone", "phone2", "phone3", "designation", "department", "linkedinUrl", "seniority",
  "state", "district", "city", "pincode", "address", "erp", "salesStatusId", "roleCategoryId", "decisionAuthorityId",
  "locationId", "notes",
] as const;

/** two SPOC rows that are one person at one client → keep one; nothing is deleted */
export async function mergeSpocs(keepId: string, dropId: string, user: { id: string }) {
  if (keepId === dropId) throw ApiError(400, "Pick two different SPOCs", "BAD_REQUEST");
  const [keep, drop] = await Promise.all([
    prisma.clientSpoc.findUnique({ where: { id: keepId } }),
    prisma.clientSpoc.findUnique({ where: { id: dropId } }),
  ]);
  if (!keep || !drop) throw ApiError(404, "SPOC not found", "NOT_FOUND");
  if (keep.clientId !== drop.clientId) {
    throw ApiError(400, "Both SPOCs must be at the same client — the same person at another client is a separate role", "BAD_REQUEST");
  }
  return prisma.$transaction(async (tx) => {
    // 1. the kept SPOC gets what it lacks
    const fill: Record<string, unknown> = {};
    for (const k of FILL_FIELDS) {
      const v = (drop as Record<string, unknown>)[k];
      if (v !== null && v !== "" && ((keep as Record<string, unknown>)[k] === null || (keep as Record<string, unknown>)[k] === "")) fill[k] = v;
    }
    // phones: drop's numbers into keep's free slots (the rest stay in the contact list)
    const kp = SPOC_PHONES.map((k) => keep[k]);
    const free = SPOC_PHONES.filter((k) => !keep[k]);
    for (const p of SPOC_PHONES.map((k) => drop[k]).filter((x): x is string => !!x)) {
      if (kp.some((x) => phoneKey(x) === phoneKey(p)) || !free.length) continue;
      fill[free.shift()!] = p;
    }
    for (const k of SPOC_PHONES) if (fill[k] === undefined) delete fill[k];
    if (Object.keys(fill).length) await tx.clientSpoc.update({ where: { id: keep.id }, data: fill });

    // 2. every contact of the dropped row's person → the kept person
    if (drop.personId && keep.personId && drop.personId !== keep.personId) {
      const cs = await tx.personContact.findMany({ where: { personId: drop.personId } });
      for (const c of cs) {
        await tx.$executeRaw`SELECT crm_add_contact(${c.tenantId}, ${keep.personId}, ${c.spocId}, ${c.kind}::"ContactKind", ${c.value}, ${c.status}::"ContactStatus", ${c.source}, ${c.addedById})`;
      }
    }
    // 3. history moves over
    const moved = {
      notes: (await tx.clientNote.updateMany({ where: { spocId: drop.id }, data: { spocId: keep.id } })).count,
      tasks: (await tx.workTask.updateMany({ where: { spocId: drop.id }, data: { spocId: keep.id } })).count,
      timeline: (await tx.clientActivity.updateMany({ where: { spocId: drop.id }, data: { spocId: keep.id } })).count,
      // the dropped row's open handler spell ends now; ended spells keep their dates
      handlerHistory:
        (await tx.clientSpocAssignment.updateMany({ where: { spocId: drop.id, endedAt: null }, data: { spocId: keep.id, endedAt: new Date() } })).count +
        (await tx.clientSpocAssignment.updateMany({ where: { spocId: drop.id }, data: { spocId: keep.id } })).count,
      outreach: (await tx.outreachPack.updateMany({ where: { spocId: drop.id }, data: { spocId: keep.id } })).count,
      runs: (await tx.stepRun.updateMany({ where: { spocId: drop.id }, data: { spocId: keep.id } })).count,
    };
    // 4. the dropped row stays, inactive, pointing at the kept one
    const keptName = [keep.firstName, keep.lastName].filter(Boolean).join(" ");
    await tx.clientSpoc.update({
      where: { id: drop.id },
      data: {
        isActive: false, email: null,
        notes: [drop.notes, `Merged into ${keptName} (${keep.id}) on ${new Date().toISOString().slice(0, 10)}`].filter(Boolean).join("\n"),
      },
    });
    await logClientActivity(tx, {
      clientId: keep.clientId, spocId: keep.id, actorId: user.id, type: "SPOC_UPDATED",
      summary: `Merged duplicate SPOC ${[drop.firstName, drop.lastName].filter(Boolean).join(" ")} into this one`,
      meta: { mergedFrom: drop.id, filled: Object.keys(fill), moved },
    });
    return { keptId: keep.id, filled: Object.keys(fill), moved };
  });
}
