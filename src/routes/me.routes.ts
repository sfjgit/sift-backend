// File: me.routes.ts
// Path: src/routes/me.routes.ts

import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { getMyPermissions } from "@/controller/permission.controller";
import { getMyRunSlots } from "@/controller/runQuota.controller";
import { getMyToday, listMyWork } from "@/controller/clientWork.controller";
import { validate } from "@/validators/validator";
import { mySlotsQuery } from "@/validators/runQuota.validators";
import { deleteMyAiKey, getMyAiKey, myAiKeyBody, saveMyAiKey, testMyAiKey } from "@/controller/myAiKey.controller";

const router = Router();

router.use(authenticateUser);

// logged-in user's map — frontend uses it to show/hide UI
router.get("/permissions", getMyPermissions);
// pipeline run slots left this day / week / month
router.get("/run-slots", validate.query(mySlotsQuery), getMyRunSlots);
// my follow-ups / calls / meetings across all clients (phone app Today + Meetings)
router.get("/work", listMyWork);
// my logged work today (calls, comments, emails, meetings booked, tasks done) — the top-bar counter
router.get("/today", getMyToday);
// F1 🔑 my own Claude key (sealed; only a masked form comes back)
router.get("/ai-key", getMyAiKey);
router.put("/ai-key", validate.body(myAiKeyBody), saveMyAiKey);
router.delete("/ai-key", deleteMyAiKey);
router.post("/ai-key/test", testMyAiKey);

export default router;
