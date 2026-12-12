-- Keep privileged functions outside public. Only the migration owner can create
-- functions here. The application gets execution on this exact signature only.
CREATE SCHEMA billing_private;
REVOKE ALL ON SCHEMA billing_private FROM PUBLIC, stockroom_app;
GRANT USAGE ON SCHEMA billing_private TO stockroom_app;
ALTER FUNCTION public.billing_lookup(text,text) SET SCHEMA billing_private;
REVOKE ALL ON FUNCTION billing_private.billing_lookup(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_private.billing_lookup(text,text) TO stockroom_app;
