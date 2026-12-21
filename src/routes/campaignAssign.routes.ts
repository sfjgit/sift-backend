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
  parseCampaignFile,
} from "@/controller/campaignAssign.controller";
import multer from "multer";

const router = Router();
router.use(authenticateUser, authorize("spocs.read"));
router.get("/meta", validate.query(assignMetaQuery), assignMeta);
router.get("/template/:id", validate.params(idParams), assignTemplate);
router.post("/check", validate.body(checkAssignBody), checkAssign);
// S4.2 Word / PDF → the six stages. Checked by extension: browsers often send a .docx with no / a generic type.
const docUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1 } }).single("file");
router.post(
  "/parse-file",
  (req, res, next) =>
    docUpload(req, res, (err: unknown) =>
      err instanceof multer.MulterError
        ? res.status(400).json({ success: false, code: "BAD_UPLOAD", message: err.code === "LIMIT_FILE_SIZE" ? "File too large: 20 MB max." : err.message })
        : next(err),
    ),
  parseCampaignFile,
);
router.post("/", validate.body(createAssignBody), createAssign);
router.get("/holidays", listHolidays);
router.post("/holidays", validate.body(holidayBody), addHoliday);
router.delete("/holidays/:id", validate.params(idParams), deleteHoliday);
// E5: sender mailboxes (admins)
router.get("/mailboxes", listMailboxes);
router.post("/mailboxes", validate.body(mailboxBody), addMailbox);
router.patch("/mailboxes/:id", validate.request({ params: idParams, body: mailboxPatch }), updateMailbox);
export default router;
