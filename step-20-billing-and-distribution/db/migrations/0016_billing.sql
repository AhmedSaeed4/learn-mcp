-- Price catalogue contains no tenant data.
CREATE TABLE public.billing_plans (
  code text PRIMARY KEY, monthly_cents integer NOT NULL, credits integer NOT NULL,
  product text UNIQUE NOT NULL, price text UNIQUE NOT NULL
);
INSERT INTO public.billing_plans VALUES
 ('Free',0,100,'prod_VnVHGXYWXXCAhA','price_1UluGgGRdVxIxW2cktCfxtlr'),
 ('Pro',1900,2000,'prod_VnVH0b0wBJUd7A','price_1UluGmGRdVxIxW2cUprwbOID'),
 ('Team',4900,10000,'prod_VnVH9MiVvlzpgR','price_1UluGqGRdVxIxW2cLqCw28cu');
REVOKE ALL ON public.billing_plans FROM PUBLIC, stockroom_app;
GRANT SELECT ON public.billing_plans TO stockroom_app;

CREATE TABLE public.billing_accounts (
 org_id text NOT NULL, environment text NOT NULL,
 plan text REFERENCES public.billing_plans DEFAULT 'Free' NOT NULL,
 state jsonb NOT NULL DEFAULT '{}', revision integer NOT NULL DEFAULT 0,
 PRIMARY KEY(org_id,environment)
);
CREATE TABLE public.billing_refs (
 org_id text NOT NULL, environment text NOT NULL, ref text NOT NULL,
 session_id text NOT NULL, PRIMARY KEY(org_id,environment,ref), UNIQUE(environment,ref)
);
CREATE TABLE public.billing_events (
 org_id text NOT NULL, environment text NOT NULL, event_id text NOT NULL,
 created bigint NOT NULL, kind text NOT NULL, reference text NOT NULL,
 PRIMARY KEY(org_id,environment,event_id)
);
CREATE TABLE public.billing_operations (
 org_id text NOT NULL, operation text NOT NULL, job text, cost integer NOT NULL CHECK(cost>=0),
 created_at timestamptz DEFAULT now(), PRIMARY KEY(org_id,operation), UNIQUE(org_id,job)
);
DO $$
DECLARE t text;
BEGIN
 FOREACH t IN ARRAY ARRAY['billing_accounts','billing_refs','billing_events','billing_operations'] LOOP
   EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC,stockroom_app',t);
   EXECUTE format('REVOKE TRUNCATE ON public.%I FROM CURRENT_USER',t);
   EXECUTE format('GRANT SELECT,INSERT ON public.%I TO stockroom_app',t);
   EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
   EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',t);
   EXECUTE format('CREATE POLICY tenant ON public.%I USING (org_id=current_setting(''app.tenant_id'',true)) WITH CHECK (org_id=current_setting(''app.tenant_id'',true))',t);
 END LOOP;
END $$;
GRANT UPDATE ON public.billing_accounts TO stockroom_app;
-- Only the migration owner executing the exact-match definer can see the mapping across tenants.
CREATE POLICY lookup_owner ON public.billing_refs FOR SELECT TO CURRENT_USER USING (true);
CREATE FUNCTION public.billing_lookup(text,text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT org_id FROM public.billing_refs WHERE environment=$1 AND ref=$2
$$;
REVOKE ALL ON FUNCTION public.billing_lookup(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.billing_lookup(text,text) TO stockroom_app;
