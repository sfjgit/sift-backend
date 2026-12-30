// File: recycle.routes.ts
// Path: src/routes/recycle.routes.ts

import { Router, type NextFunction, type Request, type Response } from "express";
import prisma from "@/utils/prisma/client";
import { getUserPermissionMap } from "@/services/permission.service";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { binCategories, listBin, restoreOneEntry, undoBatch } from "@/controller/recycle.controller";

const router = Router();
router.use(authenticateUser);

router.get("/", authorize("recycle_bin.read"), listBin);
router.get("/categories", authorize("recycle_bin.read"), binCategories);
// Undo: with recycle-bin access, anything in your scope; without it, your OWN change
// for an hour after you made it (the Undo on the "Done" toast, the AI's actions) —
// you could have put it back by hand anyway.
const UNDO_OWN_MS = 60 * 60_000;
const undoGate = async (req: Request, res: Response, next: NextFunction) => {
  const map = await getUserPermissionMap(req.user);
  const grant = map["recycle_bin.restore"];
  req.permissions = map;
  if (grant) {
    req.scope = grant === true ? null : grant;
    return next();
  }
  const rows = await prisma.changeLog.findMany({ where: { batchId: String(req.params.id) }, select: { actorId: true, createdAt: true }, take: 5000 });
  const since = Date.now() - UNDO_OWN_MS;
  if (rows.length && rows.every((r) => r.actorId === req.user.id && r.createdAt.getTime() >= since)) {
    req.scope = "OWN";
    return next();
  }
  res.status(403).json({
    success: false,
    code: "FORBIDDEN",
    message: "You can undo your own changes for an hour after making them. Older ones need recycle bin access — ask your admin.",
  });
};
router.post("/batches/:id/undo", undoGate, undoBatch);
router.post("/:id/restore", authorize("recycle_bin.restore"), restoreOneEntry);

export default router;
