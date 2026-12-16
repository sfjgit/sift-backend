-- Clear the schema drift left by c1d9fb4 "heheh" (24 Nov 2026).
--
-- That commit moved company fields off Client into ClientCompany (table
-- "ClientRegistration") and CSR money into ClientCsrFinancial, but never wrote
-- the migration that drops the old columns. The database kept them, so
-- `prisma migrate diff` wanted to bundle eight DROP COLUMNs into whatever
-- migration anyone wrote next.
--
-- Measured before writing this: csrSpentRs, csrFy, employeeCount,
-- linkedinEmployees and groupName were fully migrated (0 values at risk), but
-- categoryId (60), industryId (62) and employeeSizeId (62) still had values
-- that existed ONLY in the old column.
--
-- So: back-fill first, then a guard that aborts the whole migration if even one
-- value would still be lost, then drop. Raw values for all 1,150 affected
-- clients were exported to data-import/backup/ before this ran.

-- 1. a ClientRegistration row for any client that has company data but no row yet
INSERT INTO "ClientRegistration" ("id", "tenantId", "clientId", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, c."tenantId", c.id, NOW(), NOW()
FROM "Client" c
WHERE NOT EXISTS (SELECT 1 FROM "ClientRegistration" r WHERE r."clientId" = c.id)
  AND (c."categoryId" IS NOT NULL OR c."industryId" IS NOT NULL
    OR c."employeeSizeId" IS NOT NULL OR c."employeeCount" IS NOT NULL
    OR c."linkedinEmployees" IS NOT NULL OR NULLIF(TRIM(c."groupName"), '') IS NOT NULL);

-- 2. fill only the gaps — COALESCE never overwrites a newer value
UPDATE "ClientRegistration" r
SET "categoryId"        = COALESCE(r."categoryId",        c."categoryId"),
    "industryId"        = COALESCE(r."industryId",        c."industryId"),
    "employeeSizeId"    = COALESCE(r."employeeSizeId",    c."employeeSizeId"),
    "employeeCount"     = COALESCE(r."employeeCount",     c."employeeCount"),
    "linkedinEmployees" = COALESCE(r."linkedinEmployees", c."linkedinEmployees"),
    "groupName"         = COALESCE(r."groupName",         NULLIF(TRIM(c."groupName"), '')),
    "updatedAt"         = NOW()
FROM "Client" c
WHERE c.id = r."clientId"
  AND ( (r."categoryId"        IS NULL AND c."categoryId"        IS NOT NULL)
     OR (r."industryId"        IS NULL AND c."industryId"        IS NOT NULL)
     OR (r."employeeSizeId"    IS NULL AND c."employeeSizeId"    IS NOT NULL)
     OR (r."employeeCount"     IS NULL AND c."employeeCount"     IS NOT NULL)
     OR (r."linkedinEmployees" IS NULL AND c."linkedinEmployees" IS NOT NULL)
     OR (r."groupName"         IS NULL AND NULLIF(TRIM(c."groupName"), '') IS NOT NULL) );

-- 3. abort everything if any value would still be lost
DO $$
DECLARE lost INT;
BEGIN
  SELECT COUNT(*) INTO lost FROM "Client" c
  WHERE (c."categoryId" IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM "ClientRegistration" r WHERE r."clientId"=c.id AND r."categoryId" IS NOT NULL))
     OR (c."industryId" IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM "ClientRegistration" r WHERE r."clientId"=c.id AND r."industryId" IS NOT NULL))
     OR (c."employeeSizeId" IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM "ClientRegistration" r WHERE r."clientId"=c.id AND r."employeeSizeId" IS NOT NULL))
     OR (c."employeeCount" IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM "ClientRegistration" r WHERE r."clientId"=c.id AND r."employeeCount" IS NOT NULL))
     OR (c."linkedinEmployees" IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM "ClientRegistration" r WHERE r."clientId"=c.id AND r."linkedinEmployees" IS NOT NULL))
     OR (NULLIF(TRIM(c."groupName"), '') IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM "ClientRegistration" r WHERE r."clientId"=c.id AND r."groupName" IS NOT NULL))
     OR (c."csrSpentRs" IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM "ClientCsrFinancial" f WHERE f."clientId"=c.id));
  IF lost > 0 THEN
    RAISE EXCEPTION 'Aborted: % client(s) would lose data. Nothing dropped.', lost;
  END IF;
END $$;

-- 4. safe to drop (indexes and FK constraints on these columns go with them)
ALTER TABLE "Client"
  DROP COLUMN "categoryId",
  DROP COLUMN "industryId",
  DROP COLUMN "employeeSizeId",
  DROP COLUMN "employeeCount",
  DROP COLUMN "linkedinEmployees",
  DROP COLUMN "groupName",
  DROP COLUMN "csrSpentRs",
  DROP COLUMN "csrFy";
