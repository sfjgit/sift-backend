-- CreateEnum
CREATE TYPE "ClientAssignmentRole" AS ENUM ('SALES', 'DEVELOPER');

-- AlterTable
ALTER TABLE "ClientAssignment" ADD COLUMN     "role" "ClientAssignmentRole" NOT NULL DEFAULT 'SALES';

