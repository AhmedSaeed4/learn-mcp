-- Migration 0009: Enable pgvector, add tenant-scoped policy_documents & policy_passages
-- with forced RLS, and add description + description_embedding vector(1024) to products.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id TEXT NOT NULL CHECK (BTRIM(org_id) <> ''),
  document_id TEXT NOT NULL CHECK (BTRIM(document_id) <> ''),
  title TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id TEXT NOT NULL CHECK (BTRIM(org_id) <> ''),
  document_id TEXT NOT NULL CHECK (BTRIM(document_id) <> ''),
  line INTEGER NOT NULL CHECK (line > 0),
  content TEXT NOT NULL CHECK (BTRIM(content) <> ''),
  embedding vector(1024) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

-- Apply Step 06/07 least-privilege grants, forced RLS (USING + WITH CHECK),
-- and TRUNCATE protection to both new tables.
DO $$
DECLARE
  v_table TEXT;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'policy_documents',
    'policy_passages'
  ]
  LOOP
    EXECUTE format(
      'REVOKE ALL ON TABLE public.%I FROM PUBLIC, stockroom_app',
      v_table
    );
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO stockroom_app',
      v_table
    );
    EXECUTE format(
      'REVOKE TRUNCATE ON TABLE public.%I FROM PUBLIC, stockroom_app, CURRENT_USER',
      v_table
    );

    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_table);

    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', v_table);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I FOR ALL USING (org_id = NULLIF(current_setting(''app.tenant_id'', true), '''')) WITH CHECK (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      v_table
    );

    EXECUTE format('DROP TRIGGER IF EXISTS trg_prevent_truncate ON public.%I', v_table);
    EXECUTE format(
      'CREATE TRIGGER trg_prevent_truncate BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_business_table_truncate()',
      v_table
    );
  END LOOP;
END $$;

-- Add semantic description & 1,024-dim bge-m3 embedding column to products.
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- Populate one plain sentence per sample product for org_stockroom_demo under RLS.
DO $$
BEGIN
  PERFORM set_config('app.tenant_id', 'org_stockroom_demo', true);

  UPDATE public.products
  SET description = CASE product_id
    WHEN 'PROD-RICE25' THEN 'Aged long-grain white basmati rice packed in a heavy-duty 25 kg woven sack for restaurants and grocery retailers.'
    WHEN 'PROD-FLOUR20' THEN 'Finely milled whole wheat chakki flour in a 20 kg bulk bag for commercial bakeries and daily flatbread preparation.'
    WHEN 'PROD-OIL05' THEN 'Cholesterol-free refined canola cooking oil in a 5-liter food-grade jerrycan suitable for frying and commercial kitchens.'
    WHEN 'PROD-TEA01' THEN 'Full-bodied loose-leaf Assam and Kenyan blend black tea in a 1 kg foil-lined pouch for cafes and tea stalls.'
    WHEN 'PROD-DETER05' THEN 'High-efficiency enzymatic laundry washing powder in a 5 kg commercial pack for hotels, laundries, and households.'
    WHEN 'PROD-BLEACH10' THEN 'Concentrated chlorine-based surface disinfectant and bleach solution in a 10-liter drum for sanitizing floors and restrooms.'
    WHEN 'PROD-SPICE05' THEN 'Sun-dried whole black peppercorns in a 5 kg sealed wholesale bag for spice grinders, food processors, and restaurants.'
    WHEN 'PROD-SANIT05' THEN 'Quick-drying 70 percent alcohol liquid hand sanitizer in a 5-liter refill jug for wall dispensers and clinics.'
    ELSE description
  END
  WHERE org_id = 'org_stockroom_demo'
    AND product_id IN (
      'PROD-RICE25',
      'PROD-FLOUR20',
      'PROD-OIL05',
      'PROD-TEA01',
      'PROD-DETER05',
      'PROD-BLEACH10',
      'PROD-SPICE05',
      'PROD-SANIT05'
    );
END $$;
