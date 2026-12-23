// File: mql.controller.ts
// Path: src/controller/mql.controller.ts
//
// D8 / BG23 / BG24 — CASPA's B2G "Add MQL" + "🎯 My MQL" (b2g_spoc_dashboard.php mql_save / mql_list /
// mql_file, combined_spoc_dashboard.php my_mql / my_mql_file): an MQL lead is recorded with its proof
// (a PDF, ≤ 10 MB), the day it came in and the sales person who works it.
//
//   POST /leads/mql            multipart: spocId, receivedOn (YYYY-MM-DD, not in the future), assignedToId, file
//   GET  /leads/mql            ?mine=true → assigned to me (CASPA My MQL); otherwise what I may see
//   GET  /leads/mql/:id/file   a short-lived link to the PDF
//
// Who sees what (CASPA b2ispoc_isMqlAdmin / myMqlScope / mqlUserScope): MQL admins (super admin,
// clients.assign) see every MQL; anyone else the MQLs on SPOCs in their scope, assigned to them or added
// by them. Saving one also moves the SPOC to MQL on the lead board (never back down from SQL).
// Migrated CASPA rows keep the file name and CASPA's private link; that PDF cannot be opened from sift.

import crypto from "node:crypto";
import { Request, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import prisma from "@/utils/prisma/client";
import { spocScopeWhere } from "@/services/scope.service";
import { ApiError } from "@/utils/httpError";
import { logClientActivity } from "@/services/clientActivity.service";
import { getSignedUrl, uploadToS3 } from "@/lib/s3";

const MAX_BYTES = 10 * 1024 * 1024; // CASPA B2G_MQL_MAX_BYTES
const URL_TTL = 60 * 15;
const USER = { select: { id: true, firstName: true, lastName: true } } as const;
const who = (u: { id: string; firstName: string; lastName: string } | null) =>
  u ? { id: u.id, name: `${u.firstName} ${u.lastName}`.trim() } : null;

const isMqlAdmin = (req: Request) => !!req.user.isSuperAdmin || !!req.permissions?.["clients.assign"];

/** the MQLs this person may see */
const visibleWhere = async (req: Request): Promise<Prisma.MqlLeadWhereInput> => {
  if (isMqlAdmin(req)) return { tenantId: req.user.tenantId };
  return {
    tenantId: req.user.tenantId,
    OR: [{ assignedToId: req.user.id }, { createdById: req.user.id }, { spoc: await spocScopeWhere(req.user, req.scope!) }],
  };
};

export const mqlBody = z.object({
  spocId: z.string().uuid(),
  receivedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Lead received date is required"),
  assignedToId: z.string().uuid({ message: "Select the sales person to assign" }),
});

export const createMql = async (req: Request, res: Response) => {
  const b = req.validatedBody as z.infer<typeof mqlBody>;
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  if (b.receivedOn > today) throw ApiError(400, "Lead received date cannot be in the future", "FUTURE");

  const file = req.file;
  if (!file) throw ApiError(400, "PDF attachment is required", "NO_FILE");
  if (file.size <= 0 || file.size > MAX_BYTES) throw ApiError(400, "The PDF must be under 10 MB", "FILE_TOO_LARGE");
  // CASPA checks the bytes, not just the name: a renamed file is not a PDF
  if (!/\.pdf$/i.test(file.originalname) || file.buffer.subarray(0, 5).toString("latin1") !== "%PDF-")
    throw ApiError(400, "Only PDF files are allowed", "FILE_TYPE");
  if (!process.env.AWS_BUCKET) throw ApiError(503, "Document storage is not configured", "STORAGE_UNAVAILABLE");

  const spoc = await prisma.clientSpoc.findFirst({
    where: { ...(await spocScopeWhere(req.user, req.scope!)), id: b.spocId },
    select: { id: true, clientId: true, firstName: true, lastName: true, leadStage: true },
  });
  if (!spoc) throw ApiError(404, "SPOC not found or not in your scope", "NO_SPOC");
  const assignee = await prisma.user.findFirst({
    where: { id: b.assignedToId, tenantId: req.user.tenantId, isActive: true },
    select: { id: true, firstName: true, lastName: true },
  });
  if (!assignee) throw ApiError(400, "Selected sales person was not found", "BAD_USER");

  const fileKey = await uploadToS3({
    folder: `tenants/${req.user.tenantId}/mql/${spoc.id}`,
    fileName: file.originalname,
    buffer: file.buffer,
    mimeType: "application/pdf",
  });

  const row = await prisma.$transaction(async (tx) => {
    const m = await tx.mqlLead.create({
      data: {
        tenantId: req.user.tenantId,
        spocId: spoc.id,
        clientId: spoc.clientId,
        receivedOn: new Date(`${b.receivedOn}T00:00:00Z`),
        assignedToId: assignee.id,
        fileKey,
        fileName: file.originalname,
        createdById: req.user.id,
      },
      select: { id: true },
    });
    // the lead board: an MQL on file is an MQL (an SQL stays an SQL)
    const moved = spoc.leadStage === "NONE" || spoc.leadStage === "PRE_MQL";
    if (moved)
      await tx.clientSpoc.update({
        where: { id: spoc.id },
        data: { leadStage: "MQL", leadStageAt: new Date(), leadStageById: req.user.id },
      });
    await logClientActivity(tx, {
      clientId: spoc.clientId,
      spocId: spoc.id,
      actorId: req.user.id,
      type: "INTERACTION_LOGGED",
      summary: `MQL added: ${`${spoc.firstName} ${spoc.lastName ?? ""}`.trim()}, received ${b.receivedOn}, assigned to ${assignee.firstName} ${assignee.lastName}`.trim(),
      meta: {
        mqlId: m.id,
        sha256: crypto.createHash("sha256").update(file.buffer).digest("hex"),
        ...(moved && { leadStage: "MQL" }),
      },
    });
    return m;
  });
  res.status(201).json({ success: true, data: { id: row.id } });
};

export const mqlQuery = z.object({
  mine: z.enum(["true", "false"]).optional(),
  spocId: z.string().uuid().optional(),
});

export const listMql = async (req: Request, res: Response) => {
  const q = req.validatedQuery as z.infer<typeof mqlQuery>;
  const base = await visibleWhere(req);
  const where: Prisma.MqlLeadWhereInput = {
    AND: [base, ...(q.mine === "true" ? [{ assignedToId: req.user.id }] : []), ...(q.spocId ? [{ spocId: q.spocId }] : [])],
  };
  const [rows, mine] = await Promise.all([
    prisma.mqlLead.findMany({
      where,
      orderBy: [{ receivedOn: "desc" }, { createdAt: "desc" }],
      take: 2000,
      select: {
        id: true,
        receivedOn: true,
        fileKey: true,
        fileName: true,
        legacyFileUrl: true,
        createdAt: true,
        assignedTo: USER,
        createdBy: USER,
        spoc: { select: { id: true, firstName: true, lastName: true, designation: true, email: true, phone: true, leadStage: true } },
        client: { select: { id: true, name: true } },
      },
    }),
    prisma.mqlLead.count({ where: { AND: [base, { assignedToId: req.user.id }] } }),
  ]);
  res.json({
    success: true,
    data: {
      rows: rows.map(({ fileKey, legacyFileUrl, assignedTo, createdBy, receivedOn, ...r }) => ({
        ...r,
        receivedOn: receivedOn.toISOString().slice(0, 10),
        assignedTo: who(assignedTo),
        addedBy: who(createdBy),
        // file: in sift (opens), only in CASPA's private store (name only), or none
        file: fileKey ? "sift" : legacyFileUrl ? "caspa" : null,
      })),
      mine,
      all: isMqlAdmin(req),
    },
  });
};

export const mqlFile = async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const m = await prisma.mqlLead.findFirst({
    where: { AND: [await visibleWhere(req), { id }] },
    select: { fileKey: true, fileName: true, legacyFileUrl: true },
  });
  if (!m) throw ApiError(404, "MQL lead not found", "NOT_FOUND");
  if (!m.fileKey)
    throw ApiError(
      409,
      m.legacyFileUrl ? "This PDF is in CASPA's private storage and cannot be opened from sift" : "No PDF on this MQL",
      "NO_FILE",
    );
  const url = await getSignedUrl(m.fileKey, URL_TTL, req.query.download === "1" ? (m.fileName ?? undefined) : undefined);
  if (!url) throw ApiError(503, "Document storage is not configured", "STORAGE_UNAVAILABLE");
  res.json({ success: true, data: { url, expiresIn: URL_TTL } });
};
