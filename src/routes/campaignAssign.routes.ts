// File: campaignAssign.routes.ts
// Path: src/routes/campaignAssign.routes.ts
//
// E4 Create & Assign Campaign (CASPA ?ajax=campaign_assign + ?api=campaign_meta / camp_block) and the holiday list.
// CASPA lets anyone who can see the e-mail dashboard create a campaign; what they may put in it is
// checked per SPOC (their scope) and it always goes through the 4-level approval.
import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { idParams, validate } from "@/validators/validator";
import {
  addHoliday, assignMeta, assignMetaQuery, assignTemplate, checkAssign, checkAssignBody, createAssign, createAssignBody,
  deleteHoliday, holidayBody, listHolidays, listMailboxes, addMailbox, updateMailbox, mailboxBody, mailboxPatch,
} from "@/controller/campaignAssign.controller";

const router = Router();
router.use(authenticateUser, authorize("spocs.read"));
router.get("/meta", validate.query(assignMetaQuery), assignMeta);
router.get("/template/:id", validate.params(idParams), assignTemplate);
router.post("/check", validate.body(checkAssignBody), checkAssign);
router.post("/", validate.body(createAssignBody), createAssign);
router.get("/holidays", listHolidays);
router.post("/holidays", validate.body(holidayBody), addHoliday);
router.delete("/holidays/:id", validate.params(idParams), deleteHoliday);
// E5: sender mailboxes (admins)
router.get("/mailboxes", listMailboxes);
router.post("/mailboxes", validate.body(mailboxBody), addMailbox);
router.patch("/mailboxes/:id", validate.request({ params: idParams, body: mailboxPatch }), updateMailbox);
export default router;
