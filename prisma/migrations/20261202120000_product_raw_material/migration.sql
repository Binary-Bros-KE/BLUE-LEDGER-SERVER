-- Custom profile feature "rawMaterials": a product bought and stocked but never sold.
ALTER TABLE "products" ADD COLUMN "isRawMaterial" BOOLEAN NOT NULL DEFAULT false;
