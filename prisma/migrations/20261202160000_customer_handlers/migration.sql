-- Other salespeople who handle a customer too (ownRecordsOnly).
ALTER TABLE "customers" ADD COLUMN "handlerIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
