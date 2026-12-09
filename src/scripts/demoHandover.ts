// File: demoHandover.ts
// Path: src/scripts/demoHandover.ts
//
// Practice data for the handover flow (25 Nov 2026): a deactivated "DEMO Practice Leaver" holding 4 demo
// clients ("DEMO · …"), their SPOCs, open tasks and some activity — so people can try Handovers without
// touching real accounts. Every email is a fake *.invalid address (nothing is ever sent). Re-running
// replaces the demo; --remove deletes all of it.
//   npx tsx src/scripts/demoHandover.ts            # create (or recreate)
//   npx tsx src/scripts/demoHandover.ts --remove   # delete everything it made

import "dotenv/config";
import crypto from "node:crypto";
import bcrypt from "bcrypt";
import prisma from "@/utils/prisma/client";
import { runInTenant } from "@/utils/prisma/tenant";
import { linkSpocPersons } from "@/services/person.service";

const LEAVER_EMAIL = "demo.practice.leaver@practice.invalid";
const PREFIX = "DEMO · ";
const day = 86_400_000;

async function remove() {
  const leaver = await prisma.user.findUnique({ where: { email: LEAVER_EMAIL }, select: { id: true } });
  const cids = (await prisma.client.findMany({ where: { name: { startsWith: PREFIX } }, select: { id: true } })).map((c) => c.id);
  const spocs = await prisma.clientSpoc.findMany({ where: { clientId: { in: cids } }, select: { id: true, personId: true } });
  const sids = spocs.map((s) => s.id);
  const uids = leaver ? [leaver.id] : [];
  await prisma.handover.deleteMany({ where: { OR: [{ fromUserId: { in: uids } }, { toUserId: { in: uids } }] } }); // items cascade
  await prisma.notification.deleteMany({ where: { OR: [{ userId: { in: uids } }, { referenceId: { in: [...uids, ...cids, ...sids] } }] } });
  await prisma.clientActivity.deleteMany({ where: { clientId: { in: cids } } });
  await prisma.clientNote.deleteMany({ where: { clientId: { in: cids } } });
  await prisma.workTask.deleteMany({ where: { OR: [{ clientId: { in: cids } }, { assigneeId: { in: uids } }] } });
  await prisma.clientSpocAssignment.deleteMany({ where: { spocId: { in: sids } } });
  await prisma.personContact.deleteMany({ where: { spocId: { in: sids } } });
  await prisma.clientSpoc.deleteMany({ where: { id: { in: sids } } });
  await prisma.person.deleteMany({ where: { id: { in: spocs.map((s) => s.personId!).filter(Boolean) }, spocs: { none: {} } } });
  await prisma.clientAssignment.deleteMany({ where: { OR: [{ clientId: { in: cids } }, { userId: { in: uids } }] } });
  await prisma.clientServiceLine.deleteMany({ where: { clientId: { in: cids } } });
  await prisma.clientLocation.deleteMany({ where: { clientId: { in: cids } } });
  await prisma.client.deleteMany({ where: { id: { in: cids } } });
  if (leaver) await prisma.user.delete({ where: { id: leaver.id } });
  return { clients: cids.length, spocs: sids.length };
}

const DEMO: {
  name: string;
  kind: "INSTITUTION" | "GOVERNMENT";
  bu: "B2I" | "B2G";
  assigned: boolean;
  alsoSiva?: boolean;
  spocs: [string, string, string, string | null, string | null, string][];
  tasks: ["CALL" | "MEETING" | "TASK", string, number][];
  activity: string[];
}[] = [
  {
    name: "Sunrise University, Pune",
    kind: "INSTITUTION",
    bu: "B2I",
    assigned: true,
    alsoSiva: true,
    spocs: [
      ["Anita", "Kulkarni", "Registrar", "anita.k@sunrise.practice.invalid", "9800001001", "In Discussion"],
      ["Rohit", "Desai", "Training & Placement Officer", "rohit.d@sunrise.practice.invalid", "9800001002", "Attempting Contact"],
      ["Meera", "Joshi", "Dean — Engineering", null, "9800001003", "Fresh Mail"],
    ],
    tasks: [
      ["CALL", "Call Rohit about the AWS cloud workshop dates", -2],
      ["MEETING", "Campus visit — demo of the KaaS programme", 3],
    ],
    activity: ["Called Anita — asked for the workshop brochure", "Sent proposal for a 3-day cloud bootcamp", "Rohit: placement drive in January, interested"],
  },
  {
    name: "Lakeview College of Engineering, Mysuru",
    kind: "INSTITUTION",
    bu: "B2I",
    assigned: true,
    spocs: [
      ["Prakash", "Rao", "Principal", "principal@lakeview.practice.invalid", "9800001011", "In Discussion"],
      ["Divya", "Shetty", "HoD — CSE", "divya.s@lakeview.practice.invalid", null, "New"],
    ],
    tasks: [
      ["TASK", "Send the faculty development (FDP) calendar", 0],
      ["CALL", "Follow up with the Principal on budget approval", 1],
    ],
    activity: ["Meeting with the Principal — budget expected next month", "Divya wants a Python FDP for 40 faculty"],
  },
  {
    name: "Northstar Institute of Technology, Hyderabad",
    kind: "INSTITUTION",
    bu: "B2I",
    assigned: true,
    spocs: [
      ["Sameer", "Khan", "Vice Chancellor", "vc@northstar.practice.invalid", "9800001021", "Wrong Contact Details"],
      ["Lakshmi", "Iyer", "Placement Head", "lakshmi.i@northstar.practice.invalid", "9800001022", "In Discussion"],
      ["Arjun", "Menon", "IQAC Coordinator", "arjun.m@northstar.practice.invalid", null, "Attempting Contact"],
    ],
    tasks: [
      ["MEETING", "Online meeting with the Placement Head", 5],
      ["CALL", "Find the VC's correct number", -5],
    ],
    activity: ["VC's number bounced — look for the office line", "Lakshmi shared the NAAC report — grade A"],
  },
  {
    name: "Greenfield State Skill Mission",
    kind: "GOVERNMENT",
    bu: "B2G",
    assigned: false, // the leaver only handles SPOCs here — the client stays with its own people
    spocs: [
      ["Rajesh", "Nair", "Mission Director", "md@greenfield.practice.invalid", "9800001031", "In Discussion"],
      ["Sunita", "Verma", "Joint Director — Training", "jd@greenfield.practice.invalid", null, "Fresh Mail"],
      ["Vikram", "Patel", "Procurement Officer", null, "9800001033", "New"],
    ],
    tasks: [
      ["TASK", "Check the tender portal for the skilling RFP", 2],
      ["CALL", "Call the Mission Director about the pilot", 7],
    ],
    activity: ["Pilot for 500 youth discussed with the Mission Director", "RFP expected on the state tender portal"],
  },
];

async function create() {
  const siva = await prisma.user.findUniqueOrThrow({ where: { email: "siva.sarathy@sfjbs.com" }, select: { id: true, tenantId: true } });
  return runInTenant(siva.tenantId, async () => {
    const role = await prisma.role.findFirstOrThrow({ where: { name: "Executive" } });
    const kaas = await prisma.serviceLine.findFirstOrThrow({ where: { code: "KAAS" } });
    const status = new Map((await prisma.lookup.findMany({ where: { type: "SALES_STATUS" } })).map((l) => [l.label.toLowerCase(), l.id]));
    const leaver = await prisma.user.create({
      data: {
        tenantId: siva.tenantId, email: LEAVER_EMAIL, firstName: "DEMO", lastName: "Practice Leaver", roleId: role.id, isActive: false,
        createdById: siva.id, teamLeadId: siva.id, passwordHash: await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10),
      },
    });
    const spocIds: string[] = [];
    let n = { clients: 0, spocs: 0, tasks: 0 };
    for (const c of DEMO) {
      const bu = await prisma.businessUnit.findFirstOrThrow({ where: { code: c.bu } });
      const client = await prisma.client.create({
        data: { tenantId: siva.tenantId, name: PREFIX + c.name, entityType: c.kind, status: "ACTIVE", businessUnitId: bu.id, createdById: siva.id, approvedById: siva.id, approvedAt: new Date() },
      });
      n.clients++;
      const ago = (d: number) => new Date(Date.now() - d * day);
      if (c.assigned) await prisma.clientAssignment.create({ data: { clientId: client.id, userId: leaver.id, assignedById: siva.id, assignedAt: ago(40) } });
      if (c.alsoSiva || !c.assigned) await prisma.clientAssignment.create({ data: { clientId: client.id, userId: siva.id, assignedById: siva.id, assignedAt: ago(60) } });
      const made: string[] = [];
      for (const [first, last, designation, email, phone, st] of c.spocs) {
        const s = await prisma.clientSpoc.create({
          data: {
            tenantId: siva.tenantId, clientId: client.id, firstName: first, lastName: last, nameKey: `${first} ${last}`.toLowerCase(),
            designation, email, phone, handlerId: leaver.id, addedById: leaver.id, businessUnitId: bu.id, serviceLineId: kaas.id,
            salesStatusId: status.get(st.toLowerCase()) ?? null, approvalStatus: "APPROVED", approvedById: siva.id, approvedAt: ago(30),
          },
        });
        await prisma.clientSpocAssignment.create({ data: { spocId: s.id, assignedToId: leaver.id, assignedById: siva.id, assignedAt: ago(30) } });
        made.push(s.id);
        spocIds.push(s.id);
        n.spocs++;
      }
      for (const [kind, title, inDays] of c.tasks) {
        await prisma.workTask.create({
          data: { tenantId: siva.tenantId, clientId: client.id, spocId: made[0] ?? null, kind, title, assigneeId: leaver.id, createdById: leaver.id, dueAt: new Date(Date.now() + inDays * day) },
        });
        n.tasks++;
      }
      for (const [i, summary] of c.activity.entries()) {
        await prisma.clientActivity.create({
          data: { clientId: client.id, spocId: made[i % made.length] ?? null, actorId: leaver.id, type: "NOTE_ADDED", summary, createdAt: ago(c.activity.length - i + 1) },
        });
      }
    }
    await linkSpocPersons(spocIds);
    return { leaver: leaver.id, ...n };
  });
}

(async () => {
  const removed = await remove();
  if (process.argv.includes("--remove")) {
    console.log("demo removed", removed);
    return process.exit(0);
  }
  console.log("demo created", await create());
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
