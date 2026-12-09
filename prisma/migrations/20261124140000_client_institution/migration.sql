-- 24 Nov 2026 — B2I: the institution add-on.
--  · ClientInstitution: AISHE / AICTE / UGC status / accreditation / NAAC grade / type / affiliating university …
--  · Client.isInstitution, kept by the generic crm_addon_flag() trigger (same as hasCompany / isCsr / isGovt).
--  · INSTITUTE_TYPE pick-list and the B2I document types (NIRF, IQAC, placement, disclosures).
-- EXPAND ONLY — nothing is dropped (the old Client columns are dropped in a later contract step).

ALTER TABLE "Client" ADD COLUMN "isInstitution" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "ClientInstitution" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "caspaId" INTEGER,
    "instituteTypeId" TEXT,
    "typeDetail" TEXT,
    "affiliatingUniversity" TEXT,
    "aisheCode" TEXT,
    "aicteId" TEXT,
    "ugcStatus" TEXT,
    "accreditations" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "naacGrade" TEXT,
    "yearFounded" INTEGER,
    "isAutonomous" BOOLEAN,
    "autonomyTill" DATE,
    "forWomen" BOOLEAN,
    "isMinority" BOOLEAN,
    "programmes" TEXT,
    "levels" TEXT,
    "streams" TEXT,
    "cluster" TEXT,
    "setting" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClientInstitution_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ClientInstitution_clientId_key" ON "ClientInstitution"("clientId");

-- CreateIndex
CREATE INDEX "ClientInstitution_instituteTypeId_idx" ON "ClientInstitution"("instituteTypeId");

-- CreateIndex
CREATE INDEX "ClientInstitution_naacGrade_idx" ON "ClientInstitution"("naacGrade");

-- CreateIndex
CREATE INDEX "ClientInstitution_aisheCode_idx" ON "ClientInstitution"("aisheCode");

-- CreateIndex
CREATE UNIQUE INDEX "ClientInstitution_tenantId_caspaId_key" ON "ClientInstitution"("tenantId", "caspaId");

-- CreateIndex
CREATE INDEX "Client_tenantId_deletedAt_isInstitution_idx" ON "Client"("tenantId", "deletedAt", "isInstitution");

-- AddForeignKey
ALTER TABLE "ClientInstitution" ADD CONSTRAINT "ClientInstitution_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClientInstitution" ADD CONSTRAINT "ClientInstitution_instituteTypeId_fkey" FOREIGN KEY ("instituteTypeId") REFERENCES "Lookup"("id") ON DELETE SET NULL ON UPDATE CASCADE;


CREATE TRIGGER client_institution_flag AFTER INSERT OR DELETE ON "ClientInstitution" FOR EACH ROW EXECUTE FUNCTION crm_addon_flag('isInstitution');

-- pick-lists (every tenant)
INSERT INTO "Lookup" ("id","tenantId","type","code","label","createdAt","updatedAt")
SELECT gen_random_uuid()::text, t.id, v.type, v.code, v.label, now(), now()
FROM "Tenant" t CROSS JOIN (VALUES
  ('INSTITUTE_TYPE','CENTRAL_UNIVERSITY','Central university'),
  ('INSTITUTE_TYPE','NATIONAL_IMPORTANCE','Institute of national importance'),
  ('INSTITUTE_TYPE','STATE_PUBLIC','State public university'),
  ('INSTITUTE_TYPE','STATE_PRIVATE','Private university'),
  ('INSTITUTE_TYPE','DEEMED_GOVT','Deemed university (govt)'),
  ('INSTITUTE_TYPE','DEEMED_PRIVATE','Deemed university (private)'),
  ('INSTITUTE_TYPE','DEEMED','Deemed university'),
  ('INSTITUTE_TYPE','COLLEGE','College'),
  ('INSTITUTE_TYPE','UNIVERSITY','University'),
  ('DOCUMENT_TYPE','NIRF_REPORT','NIRF report'),
  ('DOCUMENT_TYPE','IQAC_REPORT','IQAC / AQAR report'),
  ('DOCUMENT_TYPE','PLACEMENT_REPORT','Placement report'),
  ('DOCUMENT_TYPE','PUBLIC_DISCLOSURE','Public disclosure'),
  ('DOCUMENT_TYPE','MANDATORY_DISCLOSURE','Mandatory disclosure')
) AS v(type, code, label)
WHERE NOT EXISTS (SELECT 1 FROM "Lookup" l WHERE l."tenantId" = t.id AND l.type = v.type AND l.code = v.code);
