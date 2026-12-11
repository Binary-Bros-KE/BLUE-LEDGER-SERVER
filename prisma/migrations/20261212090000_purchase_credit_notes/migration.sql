-- Purchase credit notes (lib/purchase-credit.ts): products, or part of them, taken off a purchase after the fact.
ALTER TABLE "purchases" ADD COLUMN "creditNotes" JSONB NOT NULL DEFAULT '[]';
