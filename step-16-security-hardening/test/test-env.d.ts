/// <reference types="@cloudflare/vitest-plugin/types" />
import type { D1Migration } from "@cloudflare/vitest-plugin";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS?: D1Migration[];
      TEST_OWNER_DATABASE_URL?: string;
      TEST_ENTERPRISE_OWNER_DATABASE_URL?: string;
      TEST_CONNECTOR_DATABASE_URL?: string;
      TEST_ENTERPRISE_CONNECTOR_DATABASE_URL?: string;
      TEST_WRANGLER_CONFIG_JSON?: string;
      USE_TEST_EMBEDDER?: string;
      POLICY_SIMILARITY_THRESHOLD?: string;
      REQUEST_STATE_HMAC_SECRET?: string;
    }
  }

  interface Env {
    TEST_MIGRATIONS?: D1Migration[];
    TEST_OWNER_DATABASE_URL?: string;
    TEST_ENTERPRISE_OWNER_DATABASE_URL?: string;
    TEST_CONNECTOR_DATABASE_URL?: string;
    TEST_ENTERPRISE_CONNECTOR_DATABASE_URL?: string;
    TEST_WRANGLER_CONFIG_JSON?: string;
    USE_TEST_EMBEDDER?: string;
    POLICY_SIMILARITY_THRESHOLD?: string;
    REQUEST_STATE_HMAC_SECRET?: string;
  }
}
