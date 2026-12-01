-- Who created a customer: with custom profile feature "ownRecordsOnly" someone who can't approve orders only sees their own.
ALTER TABLE "customers" ADD COLUMN "createdBy" TEXT;
