// File: whatsapp.routes.ts — CASPA's WhatsApp icon: approved messages, send (queues for n8n), My Scheduled
import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import { listWaMessages, sendWhatsapp, waQueue, waQueueQuery, waSendBody } from "@/controller/whatsapp.controller";
import { waSendGate } from "@/services/waRules.service";

const router = Router();
router.use(authenticateUser);
router.get("/messages", authorize("spocs.read"), listWaMessages);
router.post("/send", authorize("spocs.update"), validate.body(waSendBody), waSendGate, sendWhatsapp); // G12 rules: Send Now switch + send limits
router.get("/queue", authorize("spocs.read"), validate.query(waQueueQuery), waQueue);
export default router;
