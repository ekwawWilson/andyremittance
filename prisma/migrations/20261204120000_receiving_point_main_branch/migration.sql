-- AlterTable
ALTER TABLE "ReceivingPoint" ADD COLUMN     "isMainBranch" BOOLEAN NOT NULL DEFAULT false;

-- Accra is the main branch
UPDATE "ReceivingPoint" SET "isMainBranch" = true WHERE "code" = 'ACCRA';
