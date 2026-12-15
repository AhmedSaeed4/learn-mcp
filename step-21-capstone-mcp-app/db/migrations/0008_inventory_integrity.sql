GRANT UPDATE(label) ON public.company_holidays TO stockroom_app;

CREATE OR REPLACE FUNCTION public.guard_inventory_units() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME = 'products' THEN
    IF OLD.unit_code IS DISTINCT FROM NEW.unit_code THEN
      RAISE EXCEPTION 'Changing product units requires a conversion' USING ERRCODE = '23514';
    END IF;
  ELSIF OLD.decimal_places IS DISTINCT FROM NEW.decimal_places THEN
    RAISE EXCEPTION 'Unit precision is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS immutable_product_unit ON public.products;
CREATE TRIGGER immutable_product_unit BEFORE UPDATE ON public.products
FOR EACH ROW EXECUTE FUNCTION public.guard_inventory_units();
DROP TRIGGER IF EXISTS immutable_unit_precision ON public.units;
CREATE TRIGGER immutable_unit_precision BEFORE UPDATE ON public.units
FOR EACH ROW EXECUTE FUNCTION public.guard_inventory_units();

-- One independently checked paper voucher per company. Only consumption is mutable.
CREATE TABLE IF NOT EXISTS public.movement_vouchers (
  org_id text REFERENCES public.company_settings(org_id),
  reference text NOT NULL,
  intent text NOT NULL,
  reviewer text NOT NULL,
  membership text NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT now(),
  consumed_at timestamptz,
  PRIMARY KEY(org_id, reference)
);
ALTER TABLE public.movement_vouchers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.movement_vouchers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.movement_vouchers;
CREATE POLICY tenant_isolation ON public.movement_vouchers
  USING (org_id=NULLIF(current_setting('app.tenant_id',true),''))
  WITH CHECK (org_id=NULLIF(current_setting('app.tenant_id',true),''));
REVOKE ALL ON public.movement_vouchers FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON public.movement_vouchers FROM CURRENT_USER;
GRANT SELECT, INSERT, UPDATE(consumed_at) ON public.movement_vouchers TO stockroom_app;
DROP TRIGGER IF EXISTS trg_prevent_truncate ON public.movement_vouchers;
CREATE TRIGGER trg_prevent_truncate BEFORE TRUNCATE ON public.movement_vouchers
FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_business_table_truncate();
