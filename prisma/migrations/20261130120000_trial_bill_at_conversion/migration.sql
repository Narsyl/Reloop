-- Phase 7: bill on the conversion day (move next charge to today at conversion). Additive only.
ALTER TABLE "TrialConversionFunnel" ADD COLUMN "billAtConversion" BOOLEAN NOT NULL DEFAULT false;
