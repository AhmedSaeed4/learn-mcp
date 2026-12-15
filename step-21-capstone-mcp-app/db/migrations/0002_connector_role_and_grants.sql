-- Migration 0002: Least-privilege SQL connector role (`stockroom_app`) with NOBYPASSRLS.
-- Passwords are NEVER committed in migrations; preserve existing branch passwords or rotate via `npm run db:set-connector-password`.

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

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM stockroom_app;
GRANT USAGE ON SCHEMA public TO stockroom_app;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, stockroom_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, stockroom_app;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, stockroom_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.company_settings,
  public.warehouses,
  public.inventory_user_roles,
  public.warehouse_access
TO stockroom_app;

REVOKE TRUNCATE ON TABLE
  public.company_settings,
  public.warehouses,
  public.inventory_user_roles,
  public.warehouse_access
FROM PUBLIC, stockroom_app, CURRENT_USER;

REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, stockroom_app;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC, stockroom_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM PUBLIC, stockroom_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM PUBLIC, stockroom_app;
