-- After Sales: whoever brought the product in (custom profile feature "afterSalesIndividual" shows it).
ALTER TABLE "after_sales" ADD COLUMN "individualName" TEXT NOT NULL DEFAULT '', ADD COLUMN "individualPhone" TEXT NOT NULL DEFAULT '';
