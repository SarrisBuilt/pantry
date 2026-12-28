-- Row-level security. Applied by scripts/init-db.mjs after the migrations, in
-- one transaction, and safe to run again.
--
-- The app connects as app_user, which owns nothing and cannot bypass these
-- policies. Each transaction names its household with
--   SET LOCAL app.household_id = '<id>'
-- (src/lib/tenant.ts). Without it current_household_id() is NULL, every
-- comparison is NULL, and no row is visible or writable. There is deliberately
-- no setting that lifts the isolation.
--
-- The app_user role itself, with its password, is created by init-db.mjs.

CREATE OR REPLACE FUNCTION public.current_household_id() RETURNS integer
  LANGUAGE sql STABLE
  SET search_path = pg_catalog
AS $$ SELECT NULLIF(current_setting('app.household_id', true), '')::integer $$;

-- Rights on exactly these nine tables. A table added later stays unreachable
-- until it is listed here together with its policy.
GRANT USAGE ON SCHEMA public TO app_user;
GRANT SELECT, UPDATE ON public."Household" TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public."Member", public."Store", public."Item", public."ItemMapping",
  public."ListRun", public."ListRunItem", public."CartLink", public."Recipe"
  TO app_user;
GRANT USAGE, SELECT ON
  public."Member_id_seq", public."Store_id_seq", public."Item_id_seq", public."ItemMapping_id_seq",
  public."ListRun_id_seq", public."ListRunItem_id_seq", public."CartLink_id_seq", public."Recipe_id_seq"
  TO app_user;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Household', 'Member', 'Store', 'Item', 'ItemMapping', 'ListRun', 'ListRunItem', 'CartLink', 'Recipe']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', t);
  END LOOP;
END $$;

-- Tables that carry the household themselves.
CREATE POLICY tenant_isolation ON public."Household"
  USING (id = public.current_household_id())
  WITH CHECK (id = public.current_household_id());
CREATE POLICY tenant_isolation ON public."Member"
  USING ("householdId" = public.current_household_id())
  WITH CHECK ("householdId" = public.current_household_id());
CREATE POLICY tenant_isolation ON public."Store"
  USING ("householdId" = public.current_household_id())
  WITH CHECK ("householdId" = public.current_household_id());
CREATE POLICY tenant_isolation ON public."ListRun"
  USING ("householdId" = public.current_household_id())
  WITH CHECK ("householdId" = public.current_household_id());
CREATE POLICY tenant_isolation ON public."Recipe"
  USING ("householdId" = public.current_household_id())
  WITH CHECK ("householdId" = public.current_household_id());
-- An item's favorite store must belong to the same household as well.
CREATE POLICY tenant_isolation ON public."Item"
  USING ("householdId" = public.current_household_id())
  WITH CHECK (
    "householdId" = public.current_household_id()
    AND ("favoriteStoreId" IS NULL OR EXISTS (
      SELECT 1 FROM public."Store" s
      WHERE s.id = "Item"."favoriteStoreId" AND s."householdId" = public.current_household_id()))
  );

-- Child tables carry no household. EVERY parent has to belong to the current
-- one: checking a single parent would let a row join two households. A foreign
-- key alone does not help, because key checks ignore row-level security.
-- Without a WITH CHECK clause, USING also applies to new and changed rows.
CREATE POLICY tenant_isolation ON public."ItemMapping" USING (
  EXISTS (SELECT 1 FROM public."Item" i WHERE i.id = "ItemMapping"."itemId" AND i."householdId" = public.current_household_id())
  AND EXISTS (SELECT 1 FROM public."Store" s WHERE s.id = "ItemMapping"."storeId" AND s."householdId" = public.current_household_id())
);
CREATE POLICY tenant_isolation ON public."ListRunItem" USING (
  EXISTS (SELECT 1 FROM public."ListRun" r WHERE r.id = "ListRunItem"."runId" AND r."householdId" = public.current_household_id())
  AND EXISTS (SELECT 1 FROM public."Item" i WHERE i.id = "ListRunItem"."itemId" AND i."householdId" = public.current_household_id())
  AND EXISTS (SELECT 1 FROM public."Store" s WHERE s.id = "ListRunItem"."storeId" AND s."householdId" = public.current_household_id())
);
CREATE POLICY tenant_isolation ON public."CartLink" USING (
  EXISTS (SELECT 1 FROM public."ListRun" r WHERE r.id = "CartLink"."runId" AND r."householdId" = public.current_household_id())
  AND EXISTS (SELECT 1 FROM public."Store" s WHERE s.id = "CartLink"."storeId" AND s."householdId" = public.current_household_id())
);
