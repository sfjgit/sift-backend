// File: handover.routes.ts
// Path: src/routes/handover.routes.ts

import { Router } from "express";
import { z } from "zod";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import { getHoldings, getReceiver, handOverBody, pendingHandovers, postHandover, postReverse } from "@/controller/handover.controller";

const router = Router();
router.use(authenticateUser);
const userParams = z.object({ userId: z.string().uuid() });

// people who left with clients / SPOCs / tasks still on them (inside your assign scope)
router.get("/pending", authorize("clients.assign"), pendingHandovers);
// the receiver's card (who they are, what they hold, shared clients) — before /:userId
router.get("/receiver/:toUserId", authorize("clients.assign"), validate.params(z.object({ toUserId: z.string().uuid() })), getReceiver);
// undo one transferred client / SPOC (with the works that moved with it; a client also brings back its SPOCs)
router.post("/items/:itemId/reverse", authorize("clients.assign"), validate.params(z.object({ itemId: z.string().uuid() })), postReverse);
// what one person holds (?to=<receiver> marks clients the receiver already has)
router.get("/:userId", authorize("clients.assign"), validate.params(userParams), getHoldings);
// hand the picked clients / SPOCs to one person; their pending works follow on their own — needs clients.assign + spocs.assign
router.post("/:userId", authorize("clients.assign"), validate.request({ params: userParams, body: handOverBody }), postHandover);

export default router;
