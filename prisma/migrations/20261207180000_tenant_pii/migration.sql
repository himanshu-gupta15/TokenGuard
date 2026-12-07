-- Phase 5: per-tenant PII redaction settings (NULL / empty = gateway defaults).
-- AlterTable
ALTER TABLE "Tenant" ADD COLUMN     "piiEnabled" BOOLEAN,
ADD COLUMN     "piiDetectors" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_piiDetectors_known" CHECK ("piiDetectors" <@ ARRAY['EMAIL','PHONE','AADHAAR','PAN','CARD']::TEXT[]);
