// File: spocIdList.controller.ts
// Path: src/controller/spocIdList.controller.ts
//
// CASPA's "Client / SPOC IDs" upload filter (view_spoc_csr_dashboard.php L1855–2010, api=id_upload).
//
//   POST /spocs/id-lists        { name, clients[], spocs[] } → { id, name, clients, spocs, skipped }
//   GET  /spocs/id-lists/:id    the same for a saved list (its uploader only)
//
// The browser reads the .xlsx / .csv and sends the two id columns. An id is CASPA's number
// (what people have in their sheets) or a sift id. The workspace then sends ?idset=<id>, and a
// SPOC row shows when its CLIENT or the SPOC itself is listed — every count follows. Admins and
// CASPA usertype 35 only, as in CASPA; kept a day, as in CASPA.

import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "@/utils/prisma/client";
import { ApiError } from "@/utils/httpError";

const MAX_IDS = 20_000;
const KEEP_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const idCell = z.union([z.string().trim().max(60), z.number()]);
export const idListBody = z.object({
  name: z.string().trim().min(1).max(200),
  clients: z.array(idCell).max(MAX_IDS).default([]),
  spocs: z.array(idCell).max(MAX_IDS).default([]),
});

const assertAllowed = async (req: Request) => {
  if (req.user.isSuperAdmin) return;
  const me = await prisma.user.findUnique({ where: { id: req.user.id }, select: { caspaUserType: true } });
  if (me?.caspaUserType !== 35) throw ApiError(403, "This filter is only for admins and developers.", "FORBIDDEN");
};

/** split raw cells into CASPA numbers and sift ids; count what is neither */
const parse = (cells: (string | number)[]) => {
  const legacy = new Set<number>();
  const uuids = new Set<string>();
  let bad = 0;
  for (const c of cells) {
    const v = String(c).replace(/,/g, "").trim();
    if (!v) continue;
    if (UUID.test(v)) uuids.add(v.toLowerCase());
    else if (/^\d+(\.0+)?$/.test(v) && Number(v) > 0 && Number(v) < 2 ** 31) legacy.add(Math.trunc(Number(v)));
    else bad++;
  }
  return { legacy: [...legacy], uuids: [...uuids], bad };
};

const chunks = <T>(a: T[], n = 5000) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

const resolve = async (
  model: "client" | "clientSpoc",
  tenantId: string,
  cells: (string | number)[],
): Promise<{ ids: string[]; skipped: number }> => {
  const { legacy, uuids, bad } = parse(cells);
  const found = new Set<string>();
  let hitLegacy = 0;
  let hitUuid = 0;
  for (const part of chunks(legacy)) {
    const rows =
      model === "client"
        ? await prisma.client.findMany({ where: { tenantId, legacyCaspaId: { in: part } }, select: { id: true } })
        : await prisma.clientSpoc.findMany({ where: { tenantId, legacyCaspaId: { in: part } }, select: { id: true } });
    hitLegacy += rows.length;
    rows.forEach((r) => found.add(r.id));
  }
  for (const part of chunks(uuids)) {
    const rows =
      model === "client"
        ? await prisma.client.findMany({ where: { tenantId, id: { in: part } }, select: { id: true } })
        : await prisma.clientSpoc.findMany({ where: { tenantId, id: { in: part } }, select: { id: true } });
    hitUuid += rows.length;
    rows.forEach((r) => found.add(r.id));
  }
  return { ids: [...found], skipped: bad + (legacy.length - hitLegacy) + (uuids.length - hitUuid) };
};

const info = (l: { id: string; name: string; clientIds: string[]; spocIds: string[]; expiresAt: Date }) => ({
  id: l.id,
  name: l.name,
  clients: l.clientIds.length,
  spocs: l.spocIds.length,
  expiresAt: l.expiresAt,
});

export const createIdList = async (req: Request, res: Response) => {
  await assertAllowed(req);
  const body = req.body as z.infer<typeof idListBody>;
  if (!body.clients.length && !body.spocs.length)
    throw ApiError(400, 'The file has no ids — it needs a "clientid" and/or "spocid" column.', "EMPTY_LIST");
  if (body.clients.length + body.spocs.length > MAX_IDS)
    throw ApiError(400, `At most ${MAX_IDS.toLocaleString("en-IN")} ids in one list.`, "TOO_MANY");

  const tenantId = req.user.tenantId;
  const [c, s] = await Promise.all([resolve("client", tenantId, body.clients), resolve("clientSpoc", tenantId, body.spocs)]);
  if (!c.ids.length && !s.ids.length) throw ApiError(400, "None of these ids is in sift.", "NO_MATCH");

  // a day, as in CASPA; old ones are swept as new ones arrive
  await prisma.spocIdList.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  const list = await prisma.spocIdList.create({
    data: {
      tenantId,
      userId: req.user.id,
      name: body.name,
      clientIds: c.ids,
      spocIds: s.ids,
      expiresAt: new Date(Date.now() + KEEP_MS),
    },
  });
  res.status(201).json({ success: true, data: { ...info(list), skipped: c.skipped + s.skipped } });
};

const ownList = (req: { user: { id: string } }, id: string) =>
  prisma.spocIdList.findFirst({ where: { id, userId: req.user.id, expiresAt: { gt: new Date() } } });

export const idListInfo = async (req: Request, res: Response) => {
  await assertAllowed(req);
  const list = await ownList(req, String(req.params.id));
  if (!list) throw ApiError(404, "The uploaded list has expired — upload it again.", "EXPIRED");
  res.json({ success: true, data: info(list) });
};

/** the SPOC-list clause for ?idset=. A list that is not yours, or has expired, shows nothing. */
export const idsetWhere = async (req: { user: { id: string } }, id: string): Promise<Prisma.ClientSpocWhereInput> => {
  const list = await ownList(req, id);
  if (!list) return { id: { in: [] } };
  const or: Prisma.ClientSpocWhereInput[] = [];
  if (list.clientIds.length) or.push({ clientId: { in: list.clientIds } });
  if (list.spocIds.length) or.push({ id: { in: list.spocIds } });
  return or.length ? { OR: or } : { id: { in: [] } };
};
