-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "MemberRole" AS ENUM ('OWNER', 'MEMBER');

-- CreateEnum
CREATE TYPE "MatchVia" AS ENUM ('PINNED', 'SEARCH');

-- CreateEnum
CREATE TYPE "RunStatus" AS ENUM ('DRAFT', 'SCOUTING', 'PLANNED', 'STAGING', 'VERIFYING', 'CONFIRMED', 'CANCELLED', 'FAILED', 'BUILT', 'ORDERED');

-- CreateEnum
CREATE TYPE "LinkKind" AS ENUM ('DEEPLINK');

-- CreateEnum
CREATE TYPE "RecipeVerdict" AS ENUM ('LIKED', 'MEH', 'REJECTED');

-- CreateTable
CREATE TABLE "Household" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "ownerEmail" TEXT NOT NULL,
    "mealProfile" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Household_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Member" (
    "id" SERIAL NOT NULL,
    "householdId" INTEGER NOT NULL,
    "email" TEXT NOT NULL,
    "role" "MemberRole" NOT NULL DEFAULT 'MEMBER',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Member_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Store" (
    "id" SERIAL NOT NULL,
    "householdId" INTEGER NOT NULL,
    "slug" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deliveryFeeCents" INTEGER NOT NULL DEFAULT 399,
    "serviceFeePct" DOUBLE PRECISION NOT NULL DEFAULT 0.05,
    "serviceFeeMinCents" INTEGER NOT NULL DEFAULT 0,
    "freeOverCents" INTEGER,
    "minOrderCents" INTEGER NOT NULL DEFAULT 1000,

    CONSTRAINT "Store_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Item" (
    "id" SERIAL NOT NULL,
    "householdId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "defaultQty" INTEGER NOT NULL DEFAULT 1,
    "onHand" INTEGER NOT NULL DEFAULT 0,
    "cadenceDays" INTEGER,
    "lowStock" BOOLEAN NOT NULL DEFAULT false,
    "lastOrderedAt" TIMESTAMP(3),
    "favoriteStoreId" INTEGER,
    "category" TEXT,
    "matchSuggestions" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Item_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ItemMapping" (
    "id" SERIAL NOT NULL,
    "itemId" INTEGER NOT NULL,
    "storeId" INTEGER NOT NULL,
    "externalRef" TEXT NOT NULL,
    "matchedVia" "MatchVia" NOT NULL DEFAULT 'PINNED',
    "priceCents" INTEGER,
    "inStock" BOOLEAN,
    "checkedAt" TIMESTAMP(3),
    "matchKind" TEXT,
    "matchName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ItemMapping_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ListRun" (
    "id" SERIAL NOT NULL,
    "householdId" INTEGER NOT NULL,
    "status" "RunStatus" NOT NULL DEFAULT 'DRAFT',
    "planJson" JSONB,
    "verifyJson" JSONB,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ListRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ListRunItem" (
    "id" SERIAL NOT NULL,
    "runId" INTEGER NOT NULL,
    "itemId" INTEGER NOT NULL,
    "storeId" INTEGER NOT NULL,
    "qty" INTEGER NOT NULL DEFAULT 1,
    "externalRef" TEXT,
    "matchedVia" "MatchVia" NOT NULL DEFAULT 'PINNED',
    "priceCents" INTEGER,
    "added" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,

    CONSTRAINT "ListRunItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CartLink" (
    "id" SERIAL NOT NULL,
    "runId" INTEGER NOT NULL,
    "storeId" INTEGER NOT NULL,
    "url" TEXT NOT NULL,
    "kind" "LinkKind" NOT NULL DEFAULT 'DEEPLINK',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CartLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Recipe" (
    "id" SERIAL NOT NULL,
    "householdId" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "recipeJson" JSONB NOT NULL,
    "favorite" BOOLEAN NOT NULL DEFAULT false,
    "madeAt" TIMESTAMP(3),
    "verdict" "RecipeVerdict",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Recipe_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Member_householdId_email_key" ON "Member"("householdId", "email");

-- CreateIndex
CREATE INDEX "Store_householdId_idx" ON "Store"("householdId");

-- CreateIndex
CREATE UNIQUE INDEX "Store_householdId_slug_key" ON "Store"("householdId", "slug");

-- CreateIndex
CREATE INDEX "Item_householdId_idx" ON "Item"("householdId");

-- CreateIndex
CREATE INDEX "ItemMapping_storeId_idx" ON "ItemMapping"("storeId");

-- CreateIndex
CREATE UNIQUE INDEX "ItemMapping_itemId_storeId_key" ON "ItemMapping"("itemId", "storeId");

-- CreateIndex
CREATE INDEX "ListRun_householdId_idx" ON "ListRun"("householdId");

-- CreateIndex
CREATE INDEX "ListRunItem_runId_idx" ON "ListRunItem"("runId");

-- CreateIndex
CREATE INDEX "CartLink_runId_idx" ON "CartLink"("runId");

-- CreateIndex
CREATE INDEX "Recipe_householdId_createdAt_idx" ON "Recipe"("householdId", "createdAt");

-- AddForeignKey
ALTER TABLE "Member" ADD CONSTRAINT "Member_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Store" ADD CONSTRAINT "Store_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Item" ADD CONSTRAINT "Item_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Item" ADD CONSTRAINT "Item_favoriteStoreId_fkey" FOREIGN KEY ("favoriteStoreId") REFERENCES "Store"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItemMapping" ADD CONSTRAINT "ItemMapping_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ItemMapping" ADD CONSTRAINT "ItemMapping_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListRun" ADD CONSTRAINT "ListRun_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListRunItem" ADD CONSTRAINT "ListRunItem_runId_fkey" FOREIGN KEY ("runId") REFERENCES "ListRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListRunItem" ADD CONSTRAINT "ListRunItem_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListRunItem" ADD CONSTRAINT "ListRunItem_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CartLink" ADD CONSTRAINT "CartLink_runId_fkey" FOREIGN KEY ("runId") REFERENCES "ListRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CartLink" ADD CONSTRAINT "CartLink_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Recipe" ADD CONSTRAINT "Recipe_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Written by hand; Prisma's schema cannot express it, so keep it when
-- regenerating this file. A store's slug says which shop its saved links, run
-- lines and carts belong to, so it is fixed once any of those exist.
--
-- Concurrent inserts cannot slip past the check. Their foreign key holds a KEY
-- SHARE lock on the store, which an update of the slug (part of a unique key)
-- waits for, and each query in here then sees the rows committed by that time.
CREATE FUNCTION public.prevent_used_store_slug_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.slug IS DISTINCT FROM OLD.slug AND (
    EXISTS (SELECT 1 FROM public."ItemMapping" WHERE "storeId" = OLD.id)
    OR EXISTS (SELECT 1 FROM public."ListRunItem" WHERE "storeId" = OLD.id)
    OR EXISTS (SELECT 1 FROM public."CartLink" WHERE "storeId" = OLD.id)
  ) THEN
    RAISE EXCEPTION 'the slug of store % cannot change: saved products or carts use it', OLD.id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER "Store_slug_fixed_once_used"
  BEFORE UPDATE OF slug ON public."Store"
  FOR EACH ROW EXECUTE FUNCTION public.prevent_used_store_slug_change();

