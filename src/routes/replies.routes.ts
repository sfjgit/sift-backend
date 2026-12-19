// File: replies.routes.ts
// Path: src/routes/replies.routes.ts
import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import {
  aiDraft, listReplies, waiting, markBody, markReply, repliesQuery, saveDraft, saveDraftBody, sendBody, sendReply,
} from "@/controller/replies.controller";

const router = Router();
router.use(authenticateUser);
const read = authorize("spocs.read");
const act = authorize("spocs.update");
router.get("/waiting", waiting);
router.get("/", read, validate.query(repliesQuery), listReplies);
router.put("/:eventId/draft", act, validate.body(saveDraftBody), saveDraft);
router.post("/:eventId/ai-draft", act, aiDraft);
router.post("/:eventId/send", act, validate.body(sendBody), sendReply);
router.post("/:eventId/mark", act, validate.body(markBody), markReply);
export default router;
