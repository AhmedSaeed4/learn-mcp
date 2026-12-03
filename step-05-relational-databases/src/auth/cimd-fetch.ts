import { isPublicRoutableHost } from "@better-auth/core/utils/host";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * Builds a Cloudflare Workers-safe `fetchClientMetadataResource` transport for `@better-auth/cimd`.
 *
 * `@better-auth/cimd/node` passes a custom `lookup` callback to `node:https.request`, which
 * Cloudflare Workers' Node.js compatibility layer does not support. This transport validates
 * public-routable HTTPS URLs before calling global `fetch()` with `redirect: "manual"`,
 * relying on Cloudflare's edge network boundary to block private/reserved destinations.
 */
export function createCimdMetadataFetch(
  fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
): ClientMetadataResourceFetch {
  return async (input, init) => {
    const webRequest = new Request(input, init);
    const url = new URL(webRequest.url);

    if (url.protocol !== "https:") {
      throw new TypeError("CIMD metadata transport requires an HTTPS URL");
    }
    if (webRequest.method !== "GET" && webRequest.method !== "HEAD") {
      throw new TypeError("CIMD metadata transport supports only GET and HEAD");
    }
    if (url.username || url.password || webRequest.url.includes("#")) {
      throw new TypeError(
        "CIMD metadata URL must not contain credentials or a fragment",
      );
    }
    if (!isPublicRoutableHost(url.hostname)) {
      throw new TypeError(
        "CIMD metadata hostname must be a public-routable address",
      );
    }

    const signal =
      init?.signal ??
      (input instanceof Request ? input.signal : webRequest.signal);
    signal?.throwIfAborted();

    const response = await fetcher(webRequest.url, {
      method: webRequest.method,
      headers: webRequest.headers,
      redirect: "manual",
      signal,
    });

    if (
      response.redirected ||
      (response.status >= 300 && response.status < 400)
    ) {
      throw new TypeError("CIMD metadata fetch must not follow redirects");
    }

    return response;
  };
}
