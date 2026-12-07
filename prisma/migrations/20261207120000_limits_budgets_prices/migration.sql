-- Phase 3: per-key rate limits, monthly budgets (key and tenant), append-only model prices.

-- AlterTable
ALTER TABLE "ApiKey" ADD COLUMN     "monthlyBudgetUsd" DECIMAL(14,6),
ADD COLUMN     "rpmLimit" INTEGER,
ADD COLUMN     "tpmLimit" INTEGER;

-- AlterTable
ALTER TABLE "Tenant" ADD COLUMN     "monthlyBudgetUsd" DECIMAL(14,6);

-- CreateTable
CREATE TABLE "ModelPrice" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "upstreamModel" TEXT NOT NULL,
    "inputPerMTok" DECIMAL(14,6) NOT NULL,
    "outputPerMTok" DECIMAL(14,6) NOT NULL,
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ModelPrice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ModelPrice_provider_upstreamModel_effectiveFrom_key" ON "ModelPrice"("provider", "upstreamModel", "effectiveFrom");

-- Constraints Prisma cannot express: limits and prices must be sensible.
ALTER TABLE "ApiKey" ADD CONSTRAINT "ApiKey_rpmLimit_positive" CHECK ("rpmLimit" IS NULL OR "rpmLimit" > 0);
ALTER TABLE "ApiKey" ADD CONSTRAINT "ApiKey_tpmLimit_positive" CHECK ("tpmLimit" IS NULL OR "tpmLimit" > 0);
ALTER TABLE "ApiKey" ADD CONSTRAINT "ApiKey_monthlyBudgetUsd_nonneg" CHECK ("monthlyBudgetUsd" IS NULL OR "monthlyBudgetUsd" >= 0);
ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_monthlyBudgetUsd_nonneg" CHECK ("monthlyBudgetUsd" IS NULL OR "monthlyBudgetUsd" >= 0);
ALTER TABLE "ModelPrice" ADD CONSTRAINT "ModelPrice_prices_nonneg" CHECK ("inputPerMTok" >= 0 AND "outputPerMTok" >= 0);
