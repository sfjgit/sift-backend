// File: salesReview.routes.ts
// Path: src/routes/salesReview.routes.ts
//
// CASPA 📈 SPOC Sales Review (csr_sales_report_taas.php) and the lists behind its numbers.
import { Router } from "express";
import { authenticateUser } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/validators/validator";
import { salesReview, salesReviewDrill, salesReviewQuery } from "@/controller/salesReview.controller";

const router = Router();
router.use(authenticateUser);
router.get("/", authorize("spocs.read"), validate.query(salesReviewQuery), salesReview);
router.get("/drill", authorize("spocs.read"), validate.query(salesReviewQuery), salesReviewDrill);
export default router;
