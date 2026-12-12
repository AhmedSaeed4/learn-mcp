-- Migration 0005: Least-privilege SQL connector role (`stockroom_app`) with NOBYPASSRLS.
-- Passwords are NEVER committed in migrations; set per branch via `npm run db:set-connector-password`.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app WITH
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOBYPASSRLS
      NOREPLICATION;
  ELSE
    ALTER ROLE stockroom_app WITH
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOBYPASSRLS
      NOREPLICATION;
  END IF;
END $$;

-- Ensure stockroom_app is not a member of neon_superuser or any elevated group role.
DO $$
DECLARE
  v_role TEXT;
BEGIN
  FOR v_role IN
    SELECT r.rolname
    FROM pg_auth_members AS m
    INNER JOIN pg_roles AS r ON r.oid = m.roleid
    INNER JOIN pg_roles AS u ON u.oid = m.member
    WHERE u.rolname = 'stockroom_app'
  LOOP
    EXECUTE format('REVOKE %I FROM stockroom_app', v_role);
  END LOOP;
END $$;

-- Lock down schema public and default privileges so the connector role cannot run DDL or reach unexpected objects.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM stockroom_app;
GRANT USAGE ON SCHEMA public TO stockroom_app;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, stockroom_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, stockroom_app;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, stockroom_app;

-- Least-privilege DML on the 5 normalized 3NF Stockroom business tables only.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.categories,
  public.customers,
  public.products,
  public.orders,
  public.order_items
TO stockroom_app;

-- RLS does not apply to TRUNCATE; revoke TRUNCATE from connector role, PUBLIC, and current owner.
REVOKE TRUNCATE ON TABLE
  public.categories,
  public.customers,
  public.products,
  public.orders,
  public.order_items
FROM PUBLIC, stockroom_app, CURRENT_USER;

-- Keep migration metadata inaccessible to the Worker connector role.
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, stockroom_app;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC, stockroom_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM PUBLIC, stockroom_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM PUBLIC, stockroom_app;
