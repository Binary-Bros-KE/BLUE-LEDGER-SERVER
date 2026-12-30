-- Withholding VAT agents (lib/withholding-vat.ts): off for every customer until set.
ALTER TABLE "customers" ADD COLUMN "withholdsVat" BOOLEAN NOT NULL DEFAULT false;
