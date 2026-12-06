-- Phase 2: each model gets an ordered chain of provider routes (fallbacks).
-- Existing models keep working: their provider/upstream model/capabilities become route 0
-- before the old columns are dropped.

-- CreateTable
CREATE TABLE "ModelRoute" (
    "id" TEXT NOT NULL,
    "modelId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "provider" TEXT NOT NULL,
    "upstreamModel" TEXT NOT NULL,
    "contextWindow" INTEGER NOT NULL,
    "maxOutputTokens" INTEGER,
    "supportsTools" BOOLEAN NOT NULL DEFAULT false,
    "supportsVision" BOOLEAN NOT NULL DEFAULT false,
    "supportsJsonMode" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "ModelRoute_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ModelRoute_modelId_position_key" ON "ModelRoute"("modelId", "position");

-- AddForeignKey
ALTER TABLE "ModelRoute" ADD CONSTRAINT "ModelRoute_modelId_fkey" FOREIGN KEY ("modelId") REFERENCES "Model"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Copy each existing model's single provider into its first route (added by hand).
INSERT INTO "ModelRoute" ("id", "modelId", "position", "provider", "upstreamModel", "contextWindow",
                          "maxOutputTokens", "supportsTools", "supportsVision", "supportsJsonMode")
SELECT gen_random_uuid()::text, "id", 0, "provider", "upstreamModel", "contextWindow",
       "maxOutputTokens", "supportsTools", "supportsVision", "supportsJsonMode"
FROM "Model";

-- AlterTable
ALTER TABLE "Model" DROP COLUMN "contextWindow",
DROP COLUMN "maxOutputTokens",
DROP COLUMN "provider",
DROP COLUMN "supportsJsonMode",
DROP COLUMN "supportsTools",
DROP COLUMN "supportsVision",
DROP COLUMN "upstreamModel";
