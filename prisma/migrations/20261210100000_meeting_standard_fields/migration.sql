-- Meeting: two CASPA leftovers made standard (10 Dec 2026). Additive — nothing is dropped,
-- so the phone app keeps reading the old columns until it is moved across.
--
--   1. revenueGenerated was TEXT ("5 lakhs", "5L", "TBD"). A revenue field you cannot add up
--      is not a revenue field. New numeric column, back-filled by parsing the text.
--   2. category was one of 23 strings hard-coded in meeting.controller.ts (one of them,
--      "B2G_Skilling -", had no offering after the dash). Now a Lookup row like every other
--      pick list, so an admin owns it.

-- ── 1. revenue as a number ───────────────────────────────────────────────────
ALTER TABLE "MeetingDetail" ADD COLUMN "revenueAmountRs" DECIMAL(16,2);

UPDATE "MeetingDetail" m
SET "revenueAmountRs" =
  CASE
    WHEN p.txt ~ '(crore|\mcr\M)'           THEN p.num * 10000000
    WHEN p.txt ~ '(lakh|lac|\ml\M)'         THEN p.num * 100000
    WHEN p.txt ~ '(thousand|\mk\M)'         THEN p.num * 1000
    ELSE p.num
  END
FROM (
  SELECT id,
         lower(COALESCE("revenueGenerated", '')) AS txt,
         NULLIF(regexp_replace(COALESCE("revenueGenerated", ''), '[^0-9.]', '', 'g'), '') AS digits
  FROM "MeetingDetail"
  WHERE "revenueGenerated" IS NOT NULL
) raw
JOIN LATERAL (
  SELECT raw.id, raw.txt,
         CASE WHEN raw.digits ~ '^[0-9]+(\.[0-9]+)?$' THEN raw.digits::numeric END AS num
) p ON TRUE
WHERE m.id = p.id AND p.num IS NOT NULL;

-- ── 2. category as a pick list ───────────────────────────────────────────────
ALTER TABLE "MeetingDetail" ADD COLUMN "categoryId" TEXT;
CREATE INDEX "MeetingDetail_categoryId_idx" ON "MeetingDetail"("categoryId");
ALTER TABLE "MeetingDetail"
  ADD CONSTRAINT "MeetingDetail_categoryId_fkey"
  FOREIGN KEY ("categoryId") REFERENCES "Lookup"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- every tenant gets the list (same rows as config/lookups.ts MEETING_CATEGORY)
INSERT INTO "Lookup" ("id", "tenantId", "type", "code", "label", "order", "isActive", "isSystem", "createdAt", "updatedAt")
SELECT gen_random_uuid(), t."id", 'MEETING_CATEGORY', v.code, v.label, v.ord, TRUE, FALSE, NOW(), NOW()
FROM "Tenant" t
CROSS JOIN (VALUES
  ('ENT_CSR','Enterprise · CSR',1),
  ('ENT_KAAS','Enterprise · KaaS',2),
  ('ENT_OEM','Enterprise · OEM',3),
  ('ENT_TAAS','Enterprise · TaaS',4),
  ('B2I_KAAS_STUDENTS','B2I · KaaS (students)',5),
  ('B2I_OEM','B2I · OEM',6),
  ('B2I_FACULTY_DEPLOYMENT','B2I · Faculty deployment',7),
  ('B2I_FACULTY_TRAINING','B2I · Faculty training',8),
  ('B2I_CSR','B2I · CSR',9),
  ('B2G_SKILLING_CPSU','B2G Skilling · CPSU scheme training',10),
  ('B2G_SKILLING_SPSU','B2G Skilling · SPSU scheme training',11),
  ('B2G_SKILLING_OEM','B2G Skilling · OEM',12),
  ('B2G_SKILLING_TAAS','B2G Skilling · TaaS',13),
  ('B2G_SKILLING_CSR','B2G Skilling · CSR',14),
  ('B2G_SKILLING_OTHER','B2G Skilling · Other',15),
  ('B2G_PSU_KAAS','B2G PSU · KaaS',16),
  ('B2G_PSU_OEM','B2G PSU · OEM',17),
  ('B2G_PSU_TAAS','B2G PSU · TaaS',18),
  ('B2G_PSU_CSR','B2G PSU · CSR',19),
  ('GLOBAL_KAAS','Global · KaaS',20),
  ('GLOBAL_OEM','Global · OEM',21),
  ('GLOBAL_TAAS','Global · TaaS',22),
  ('GLOBAL_CSR','Global · CSR',23)
) AS v(code, label, ord)
ON CONFLICT ("tenantId", "type", "code") DO NOTHING;

-- point existing meetings at their row; "B2G_Skilling -" (no offering) becomes "· Other"
UPDATE "MeetingDetail" m
SET "categoryId" = l."id"
FROM "WorkTask" t,
     "Lookup" l,
     (VALUES
       ('Enterprise -CSR','ENT_CSR'),
       ('Enterprise -KaaS','ENT_KAAS'),
       ('Enterprise -OEM','ENT_OEM'),
       ('Enterprise -TaaS','ENT_TAAS'),
       ('B2I -KaaS_Students','B2I_KAAS_STUDENTS'),
       ('B2I -OEM','B2I_OEM'),
       ('B2I -Faculty Deployment','B2I_FACULTY_DEPLOYMENT'),
       ('B2I -Faculty Training','B2I_FACULTY_TRAINING'),
       ('B2I -CSR','B2I_CSR'),
       ('B2G_Skilling -','B2G_SKILLING_OTHER'),
       ('B2G_Skilling -CPSU Scheme Training','B2G_SKILLING_CPSU'),
       ('B2G_Skilling -SPSU Scheme Training','B2G_SKILLING_SPSU'),
       ('B2G_Skilling -OEM','B2G_SKILLING_OEM'),
       ('B2G_Skilling -TaaS','B2G_SKILLING_TAAS'),
       ('B2G_Skilling -CSR','B2G_SKILLING_CSR'),
       ('B2G_PSU -KaaS','B2G_PSU_KAAS'),
       ('B2G_PSU -OEM','B2G_PSU_OEM'),
       ('B2G_PSU -TaaS','B2G_PSU_TAAS'),
       ('B2G_PSU -CSR','B2G_PSU_CSR'),
       ('Global -KaaS','GLOBAL_KAAS'),
       ('Global -OEM','GLOBAL_OEM'),
       ('Global -TaaS','GLOBAL_TAAS'),
       ('Global -CSR','GLOBAL_CSR')
     ) AS map(legacy, code)
WHERE m."taskId" = t."id"
  AND l."tenantId" = t."tenantId"
  AND l."type" = 'MEETING_CATEGORY'
  AND l."code" = map.code
  AND m."category" = map.legacy;
