-- 25 Nov 2026 — every email / phone / LinkedIn of a person kept as its own row (PersonContact).
--  · a trigger on ClientSpoc adds each value any screen, engine or import saves — an overwritten value
--    stays in the list; ClientSpoc.email / phone stay the SPOC's main ones (screens, filters, phone app)
--  · filled now from the SPOCs that exist
-- EXPAND ONLY.

-- CreateEnum
CREATE TYPE "ContactKind" AS ENUM ('EMAIL', 'PHONE', 'LINKEDIN');

-- CreateEnum
CREATE TYPE "ContactStatus" AS ENUM ('UNVERIFIED', 'GOOD', 'RISKY', 'WRONG');

-- CreateTable
CREATE TABLE "PersonContact" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "spocId" TEXT,
    "kind" "ContactKind" NOT NULL,
    "value" TEXT NOT NULL,
    "valueKey" TEXT NOT NULL,
    "status" "ContactStatus" NOT NULL DEFAULT 'UNVERIFIED',
    "source" TEXT,
    "addedById" TEXT,
    "statusById" TEXT,
    "statusAt" TIMESTAMP(3),
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PersonContact_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PersonContact_tenantId_kind_valueKey_idx" ON "PersonContact"("tenantId", "kind", "valueKey");

-- CreateIndex
CREATE INDEX "PersonContact_spocId_idx" ON "PersonContact"("spocId");

-- CreateIndex
CREATE UNIQUE INDEX "PersonContact_personId_kind_valueKey_key" ON "PersonContact"("personId", "kind", "valueKey");

-- AddForeignKey
ALTER TABLE "PersonContact" ADD CONSTRAINT "PersonContact_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Person"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PersonContact" ADD CONSTRAINT "PersonContact_spocId_fkey" FOREIGN KEY ("spocId") REFERENCES "ClientSpoc"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- the dedupe key of a value
CREATE OR REPLACE FUNCTION crm_contact_key(k "ContactKind", v text) RETURNS text AS $fn$
DECLARE d text;
BEGIN
  IF v IS NULL OR btrim(v) = '' THEN RETURN NULL; END IF;
  IF k = 'EMAIL' THEN RETURN lower(btrim(v)); END IF;
  IF k = 'PHONE' THEN
    d := regexp_replace(v, '\D', '', 'g');
    IF length(d) < 6 THEN RETURN NULL; END IF;
    RETURN right(d, 10);
  END IF;
  -- LinkedIn: the path, without protocol / host / query / trailing slash
  RETURN rtrim(regexp_replace(regexp_replace(lower(btrim(v)), '^https?://([a-z]+\.)?linkedin\.com', ''), '[?#].*$', ''), '/');
END $fn$ LANGUAGE plpgsql IMMUTABLE;

CREATE OR REPLACE FUNCTION crm_add_contact(tid text, pid text, sid text, k "ContactKind", v text, st "ContactStatus", src text, who text)
RETURNS void AS $fn$
DECLARE key text := crm_contact_key(k, v);
BEGIN
  IF pid IS NULL OR key IS NULL OR key = '' THEN RETURN; END IF;
  INSERT INTO "PersonContact" ("id","tenantId","personId","spocId","kind","value","valueKey","status","source","addedById","createdAt","updatedAt")
  VALUES (gen_random_uuid()::text, tid, pid, sid, k, btrim(v), key, st, src, who, now(), now())
  ON CONFLICT ("personId","kind","valueKey") DO UPDATE
    -- a known status beats "unverified"; nothing else is overwritten
    SET "status" = CASE WHEN "PersonContact"."status" = 'UNVERIFIED' AND EXCLUDED."status" <> 'UNVERIFIED' THEN EXCLUDED."status" ELSE "PersonContact"."status" END,
        "updatedAt" = CASE WHEN "PersonContact"."status" = 'UNVERIFIED' AND EXCLUDED."status" <> 'UNVERIFIED' THEN now() ELSE "PersonContact"."updatedAt" END;
END $fn$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION crm_spoc_contacts() RETURNS trigger AS $fn$
DECLARE
  src text := (SELECT l.code FROM "Lookup" l WHERE l.id = NEW."sourceId");
  esrc text := COALESCE((SELECT l.code FROM "Lookup" l WHERE l.id = NEW."emailSourceId"), src);
  est "ContactStatus" := CASE NEW."emailStatus"::text WHEN 'GOOD' THEN 'GOOD' WHEN 'RISKY' THEN 'RISKY' WHEN 'BAD' THEN 'WRONG' ELSE 'UNVERIFIED' END::"ContactStatus";
BEGIN
  IF NEW."personId" IS NULL THEN RETURN NULL; END IF;
  -- the SPOC moved to another person: what was found on it moves along
  IF TG_OP = 'UPDATE' AND OLD."personId" IS NOT NULL AND OLD."personId" <> NEW."personId" THEN
    DELETE FROM "PersonContact" c WHERE c."spocId" = NEW.id AND c."personId" = OLD."personId"
      AND EXISTS (SELECT 1 FROM "PersonContact" x WHERE x."personId" = NEW."personId" AND x."kind" = c."kind" AND x."valueKey" = c."valueKey");
    UPDATE "PersonContact" SET "personId" = NEW."personId", "updatedAt" = now() WHERE "spocId" = NEW.id AND "personId" = OLD."personId";
  END IF;
  PERFORM crm_add_contact(NEW."tenantId", NEW."personId", NEW.id, 'EMAIL', NEW.email, est, esrc, NEW."addedById");
  PERFORM crm_add_contact(NEW."tenantId", NEW."personId", NEW.id, 'PHONE', NEW.phone, 'UNVERIFIED', src, NEW."addedById");
  PERFORM crm_add_contact(NEW."tenantId", NEW."personId", NEW.id, 'PHONE', NEW.phone2, 'UNVERIFIED', src, NEW."addedById");
  PERFORM crm_add_contact(NEW."tenantId", NEW."personId", NEW.id, 'PHONE', NEW.phone3, 'UNVERIFIED', src, NEW."addedById");
  PERFORM crm_add_contact(NEW."tenantId", NEW."personId", NEW.id, 'LINKEDIN', NEW."linkedinUrl", 'UNVERIFIED', src, NEW."addedById");
  RETURN NULL;
END $fn$ LANGUAGE plpgsql;

CREATE TRIGGER spoc_contacts AFTER INSERT OR UPDATE OF email, phone, phone2, phone3, "linkedinUrl", "personId", "emailStatus"
  ON "ClientSpoc" FOR EACH ROW EXECUTE FUNCTION crm_spoc_contacts();

-- fill from the SPOCs that exist (oldest first, so the first finder is the one recorded)
DO $$
DECLARE s record;
BEGIN
  FOR s IN SELECT * FROM "ClientSpoc" WHERE "personId" IS NOT NULL ORDER BY "createdAt" LOOP
    PERFORM crm_add_contact(s."tenantId", s."personId", s.id, 'EMAIL', s.email,
      CASE s."emailStatus"::text WHEN 'GOOD' THEN 'GOOD' WHEN 'RISKY' THEN 'RISKY' WHEN 'BAD' THEN 'WRONG' ELSE 'UNVERIFIED' END::"ContactStatus",
      COALESCE((SELECT l.code FROM "Lookup" l WHERE l.id = s."emailSourceId"), (SELECT l.code FROM "Lookup" l WHERE l.id = s."sourceId")), s."addedById");
    PERFORM crm_add_contact(s."tenantId", s."personId", s.id, 'PHONE', s.phone, 'UNVERIFIED', (SELECT l.code FROM "Lookup" l WHERE l.id = s."sourceId"), s."addedById");
    PERFORM crm_add_contact(s."tenantId", s."personId", s.id, 'PHONE', s.phone2, 'UNVERIFIED', (SELECT l.code FROM "Lookup" l WHERE l.id = s."sourceId"), s."addedById");
    PERFORM crm_add_contact(s."tenantId", s."personId", s.id, 'PHONE', s.phone3, 'UNVERIFIED', (SELECT l.code FROM "Lookup" l WHERE l.id = s."sourceId"), s."addedById");
    PERFORM crm_add_contact(s."tenantId", s."personId", s.id, 'LINKEDIN', s."linkedinUrl", 'UNVERIFIED', (SELECT l.code FROM "Lookup" l WHERE l.id = s."sourceId"), s."addedById");
  END LOOP;
END $$;
