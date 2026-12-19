-- CASPA client attributes for the workspace filter pop-up
ALTER TABLE "ClientCsr" ADD COLUMN "region" TEXT,
ADD COLUMN "technologyType" TEXT,
ADD COLUMN "internshipType" TEXT,
ADD COLUMN "implementingState" TEXT,
ADD COLUMN "sector" TEXT,
ADD COLUMN "subSector" TEXT;
