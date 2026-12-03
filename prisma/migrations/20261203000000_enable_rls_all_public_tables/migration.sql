-- Enable Row-Level Security (RLS) on every table and partition in the `public`
-- schema (including `_prisma_migrations`, `vehicle_relocations`, `fleet_chat_messages`,
-- and `driver_locations_*` partitions), with NO policies created so `anon` and
-- `authenticated` PostgREST access remains deny-all by default.
--
-- Server-side Prisma connects as `postgres` (table owner / BYPASSRLS), so all
-- application queries and migrations continue working normally.

DO $$
DECLARE
  r RECORD;
  n integer := 0;
BEGIN
  FOR r IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace ns ON ns.oid = c.relnamespace
    WHERE ns.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND NOT c.relrowsecurity
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', r.relname);
    n := n + 1;
  END LOOP;
  RAISE NOTICE 'enable_rls_all_public_tables: RLS enabled on % table(s)', n;
END $$;

-- Ensure no lingering permissive policies remain on any `public` table.
DO $$
DECLARE
  pol RECORD;
  n integer := 0;
BEGIN
  FOR pol IN
    SELECT policyname, tablename
    FROM pg_policies
    WHERE schemaname = 'public'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', pol.policyname, pol.tablename);
    n := n + 1;
  END LOOP;
  RAISE NOTICE 'enable_rls_all_public_tables: dropped % policy/policies', n;
END $$;
