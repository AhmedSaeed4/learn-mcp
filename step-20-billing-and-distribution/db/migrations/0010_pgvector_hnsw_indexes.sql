-- Migration 0010: HNSW vector_cosine_ops indexes for policy_passages & products,
-- plus GIN full-text index for hybrid product-code and keyword lookup.

CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding_hnsw
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_products_description_embedding_hnsw
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops)
  WHERE description_embedding IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_products_search_fts
  ON public.products
  USING gin (to_tsvector('simple', sku || ' ' || product_id || ' ' || name || ' ' || description));
