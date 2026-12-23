-- AlterTable
ALTER TABLE "ClientCsr" ADD COLUMN     "authorisedCategory" TEXT,
ADD COLUMN     "caspaBaseLocation" TEXT,
ADD COLUMN     "itExpenses" TEXT,
ADD COLUMN     "placementPrograms" JSONB,
ADD COLUMN     "skillingPrograms" JSONB;

