-- Phase 4: per-tenant semantic cache threshold.
-- AlterTable
ALTER TABLE "Tenant" ADD COLUMN     "cacheSimilarityThreshold" DOUBLE PRECISION;
ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_cacheSimilarityThreshold_range" CHECK ("cacheSimilarityThreshold" IS NULL OR ("cacheSimilarityThreshold" >= 0 AND "cacheSimilarityThreshold" <= 1));
