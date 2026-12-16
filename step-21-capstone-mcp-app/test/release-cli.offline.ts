import {productionReceipt,verifyProductionVersion} from "../scripts/production-release.ts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertDeployableConfig,
  assertValidWorkerBindings,
  deploymentArgs,
  withBootstrapFile,
} from "../scripts/deploy.ts";
import { mintReadOnlySmokeToken, SmokeAuthError } from "../scripts/smoke-auth.ts";
import { runSmoke } from "../scripts/smoke.ts";

const label = "foodninja2069";
const settings = { STOCKROOM_SMOKE_ORG:"fixture", STOCKROOM_SMOKE_WAREHOUSE:"WH-A", STOCKROOM_WORKERS_DEV_SUBDOMAIN: label };
afterEach(() => vi.unstubAllGlobals());

it.each(["staging", "production"])(
  "requires an authenticated %s smoke and rejects bootstrap",
  async (mode) => {
    const args = [mode, "--check-config"];
    await expect(runSmoke(args, settings)).rejects.toThrow(
      "STOCKROOM_SMOKE_EMAIL",
    );
    await expect(runSmoke(args, { ...settings, STOCKROOM_BOOTSTRAP_RELEASE: "true" })).rejects.toThrow("Bootstrap");
  },
);

it.each(["staging", "production"])(
  "checks %s health, login, OAuth and read-only MCP headers offline",
  async (mode) => {
    const worker = "learn-mcp-step-21" + (mode === "staging" ? "-staging" : "");
    const origin = "https://" + worker + "." + label + ".workers.dev";
    const issuer = origin + "/api/auth";
    const resource = origin + "/mcp";
    const metadata = origin + "/.well-known/oauth-protected-resource/mcp";
    const claims = {
      sub: "manager",
      org_id: "fixture",
      sid: "fixture-session",
      aud: resource,
      scope: "stockroom:read",
      exp: Date.now() / 1000 + 60,
    };
    const fixture =
      "fixture." +
      Buffer.from(JSON.stringify(claims)).toString("base64url") +
      ".unsigned";
    const calls: string[] = [];
    const paths: string[] = [];
    const profile = { role:"member", organizationId: "fixture", userId: "manager" };
    let empty=false;
    let role="staff";
    let wrongWarehouseOrg = false;
    let writable=false;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(init.redirect).toBe("error");
      expect(new URL(url).origin).toBe(origin);
      paths.push(new URL(url).pathname);
      if (url === origin + "/health")
        return Response.json({
          ok: true,
          service: "learn-mcp-step-21",
          worker,
        });
      if (url === origin + "/login")
        return new Response('<form id="login-form"></form>', {
          headers: { "content-type": "text/html" },
        });
      if (url === metadata)
        return Response.json({ resource, authorization_servers: [issuer] });
      if (url === origin + "/.well-known/oauth-authorization-server")
        return Response.json({
          issuer,
          authorization_endpoint: issuer + "/oauth2/authorize",
          token_endpoint: issuer + "/oauth2/token",
        });
      expect(url).toBe(resource);
      const headers = new Headers(init.headers);
      if (!headers.has("Authorization"))
        return new Response(null, {
          status: 401,
          headers: {
            "www-authenticate": 'Bearer resource_metadata="' + metadata + '"',
          },
        });
      const body = JSON.parse(String(init.body));
      const names = ["who_am_i", "list_my_warehouses"];
      if (body.method === "tools/list")
        return Response.json({
          result: {
            tools: names.map((name) => ({
              name,
              annotations: { readOnlyHint: true },
            })),
          },
        });
      expect(headers.get("Mcp-Method")).toBe("tools/call");
      expect(headers.get("Mcp-Name")).toBe(body.params.name);
      calls.push(body.params.name);
      const structuredContent =
        body.params.name === "who_am_i"
          ? profile
          : {
              organizationId: wrongWarehouseOrg ? "unrelated" : "fixture",
              organizationName: "Fixture Company",
              effectiveRole: role,
              warehouses: empty?[]:[{code:"WH-A",active:true,canWrite:writable,accessKind:"permanent"}],
              summary: "ok",
            };
      return Response.json({ result: { structuredContent } });
    });
    await expect(runSmoke([mode], { ...settings, STOCKROOM_SMOKE_TOKEN: fixture })).rejects.toThrow("Static");
    const credentials = { ...settings, STOCKROOM_SMOKE_EMAIL: "test@example.invalid", STOCKROOM_SMOKE_PASSWORD: "fixture" };
    const mintToken = vi.fn(async () => ({ accessToken: fixture, identity: { ...profile } }));
    await runSmoke([mode], credentials, { mintToken });
    expect(paths).toEqual([
      "/health",
      "/login",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server",
      "/mcp",
      "/mcp",
      "/mcp",
      "/mcp",
    ]);
    expect(calls).toEqual(["who_am_i", "list_my_warehouses"]);
    const retry = () =>
      runSmoke([mode], credentials, { mintToken });
    profile.organizationId = "unrelated";
    await expect(retry()).rejects.toThrow("expected user and company");
    profile.organizationId = "fixture";
    profile.userId = "other-manager";
    await expect(retry()).rejects.toThrow("expected user and company");
    expect(calls.slice(2)).toEqual(["who_am_i", "who_am_i"]);
    profile.userId = "manager";
    wrongWarehouseOrg = true;
    await expect(retry()).rejects.toThrow("expected company scope");
    expect(mintToken).toHaveBeenCalledTimes(4);
    wrongWarehouseOrg=false;
    empty=true;
    await expect(retry()).rejects.toThrow("expected company scope");
    empty=false;
    {
      writable=true;
      await expect(retry()).rejects.toThrow("expected company scope");
      writable=false;
    }
    role="manager";
    await expect(retry()).rejects.toThrow("expected company scope");
    await expect(runSmoke([mode],{...credentials,STOCKROOM_SMOKE_ORG:"another"},{mintToken})).rejects.toThrow();
  },
);

const sha = "a".repeat(40);
const release = {
  ...settings,
  GITHUB_ACTIONS: "true",
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "push",
  GITHUB_SHA: sha,
  CLOUDFLARE_ACCOUNT_ID: "95ae90a2d695a1b7fb82f1859ab0fc21",
  CLOUDFLARE_API_TOKEN: "offline-fixture",
  STOCKROOM_RELEASE_MODE: "production",
  STOCKROOM_APPROVED_SHA: sha,
};

it.each(["staging", "production"])(
  "limits %s release arguments to a matching prebuilt deployment",
  (mode) => {
    const args = deploymentArgs([mode], {
      ...release,
      STOCKROOM_RELEASE_MODE: mode,
      STOCKROOM_APPROVED_SHA: mode === "production" ? sha : undefined,
    });
    expect(args).toEqual([
      "deploy",
      "--prebuilt",
      "--mode",
      mode,
      "--no-provision",
      "--message",
      "Step 21 " + sha,
    ]);
  },
);

it("blocks unapproved, superseded, cross-account and ungated releases", () => {
  for (const invalid of [
    { GITHUB_REF: "refs/heads/feature" },
    { GITHUB_EVENT_NAME: "pull_request" },
    { STOCKROOM_APPROVED_SHA: undefined },
    { STOCKROOM_APPROVED_SHA: "b".repeat(40) },
    { STOCKROOM_RELEASE_MODE: "staging" },
    { CLOUDFLARE_ACCOUNT_ID: "other-account" },
    { STOCKROOM_WORKERS_DEV_SUBDOMAIN: "other-account" },
    { CLOUDFLARE_API_TOKEN: "" },
    { GITHUB_ACTIONS: undefined },
  ])
    expect(() =>
      deploymentArgs(["production"], { ...release, ...invalid }),
    ).toThrow();
  for (const args of [
    [],
    ["--allow-ungated"],
    ["production", "--force"],
    ["test"],
    ["development"],
  ]) {
    expect(() => deploymentArgs(args, release)).toThrow();
  }
});

it("keeps initial bindings out of routine releases and removes the temporary file on failure", () => {
  expect(()=>withBootstrapFile({STOCKROOM_BOOTSTRAP_RELEASE:"true",GITHUB_RUN_ATTEMPT:"1"},vi.fn())).toThrow("Bootstrap disabled");
  expect(()=>withBootstrapFile({BOOTSTRAP_AUTH:"fixture"},vi.fn())).toThrow();
  expect(withBootstrapFile({},args=>args)).toEqual([]);
});

it.each(["staging", "production"] as const)(
  "validates verified %s Step 21 Cloudflare resource bindings",
  async (mode) => {
    vi.stubEnv("STOCKROOM_WORKERS_DEV_SUBDOMAIN", label);
    try {
      await expect(assertDeployableConfig(mode)).resolves.toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it("blocks deployment if any binding uses a placeholder or Step 20 resource ID", () => {
  expect(() =>
    assertValidWorkerBindings("staging", {
      name: "learn-mcp-step-21-staging",
      env: {
        AUTH_DB: { type: "d1", id: "PLACEHOLDER_STEP_21_STAGING_D1_ID" },
        HYPERDRIVE: { type: "hyperdrive", id: "dc1cfc4541974b2eaf1d73dbc66135db" },
      },
    } as never),
  ).toThrow("placeholder ID");

  expect(() =>
    assertValidWorkerBindings("staging", {
      name: "learn-mcp-step-21-staging",
      env: {
        AUTH_DB: { type: "d1", id: "cae15f3c-bacb-4f49-bcea-1943e337e35e" },
        HYPERDRIVE: { type: "hyperdrive", id: "real-shared-hd" },
      },
    } as never),
  ).toThrow("references a Step 20 resource ID");
});

function buildJwtFixture(claims: Record<string, unknown>): string {
  return (
    "fixture." +
    Buffer.from(JSON.stringify(claims)).toString("base64url") +
    ".unsigned"
  );
}

it.each([
  ["HTML", () => new Response("<html>Login</html>")],
  ["invalid JSON", () => new Response("{", { headers: { "Content-Type": "application/json" } })],
  ["unmarked JSON", () => Response.json({ url: "/login?sig=fixture" })],
  ["false redirect", () => Response.json({ redirect: false, url: "/login?sig=fixture" })],
  ["non-string URL", () => Response.json({ redirect: true, url: 7 })],
  ["malformed URL", () => Response.json({ redirect: true, url: "https://[" })],
  ["external JSON", () => Response.json({ redirect: true, url: "//other.example/login?sig=fixture" })],
  ["external Location", () => new Response(null, { status: 302, headers: { location: "//other.example/login?sig=fixture" } })],
  ["wrong path", () => Response.json({ redirect: true, url: "/error?sig=fixture" })],
  ["missing signature", () => Response.json({ redirect: true, url: "/login?ba_param=client_id&client_id=fixture" })],
  ["duplicate signature", () => Response.json({ redirect: true, url: "/login?sig=a&sig=b" })],
  ["missing Location", () => new Response(null, { status: 302 })],
  ["unexpected status", () => Response.json({ redirect: true, url: "/login?sig=fixture" }, { status: 403 })],
] as const)("rejects %s before sending smoke credentials", async (_, reply) => {
  const paths: string[] = [];
  await expect(mintReadOnlySmokeToken({
    origin: `https://learn-mcp-step-21-staging.${label}.workers.dev`,
    email: "reader@example.org",
    password: "synthetic-password",
    fetchFn: async (input) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      if (path === "/api/auth/oauth2/register") return Response.json({ client_id: "fixture" });
      return reply();
    },
  })).rejects.toThrow(SmokeAuthError);
  expect(paths).toEqual(["/api/auth/oauth2/register", "/api/auth/oauth2/authorize"]);
});

it.each([[302,"-staging"],[200,"-staging"],[302,""],[200,""]] as const)("mints a read-only token via HTTP %i OAuth PKCE for step-21%s and refuses wrong audiences", async (status,suffix) => {
  const origin = `https://learn-mcp-step-21${suffix}.${label}.workers.dev`;
  const mcpUrl = `${origin}/mcp`;
  let authorizeScope = "";
  let authorizeState = "";
  let tokenResource = "";

  const validToken = buildJwtFixture({
    sub: "smoke-reader",
    org_id: "org_smoke",
    sid: "sid_smoke_1",
    aud: mcpUrl,
    scope: "stockroom:read",
    exp: Math.floor(Date.now() / 1000) + 120,
  });

  const minted = await mintReadOnlySmokeToken({
    organizationId:"org_smoke",
    origin,
    email: "smoke-reader@stockroom.example",
    password: "synthetic-smoke-password",
    fetchFn: async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe(origin);
      if (url.pathname === "/api/auth/oauth2/register") {
        return Response.json({ client_id: "smoke_client_1" }, { status: 201 });
      }
      if (url.pathname === "/api/auth/oauth2/authorize") {
        authorizeScope = url.searchParams.get("scope") ?? "";
        authorizeState = url.searchParams.get("state") ?? "";
        expect(url.searchParams.get("resource")).toBe(mcpUrl);
        expect(init?.redirect).toBe("manual");
        if (status === 200) return Response.json({
          redirect: true,
          url: "/login?client_id=smoke_client_1&ba_param=client_id&sig=oksig&ignored=1",
        });
        return new Response(null, {
          status: 302,
          headers: {
            location: `${origin}/login?client_id=smoke_client_1&ba_param=client_id&sig=oksig`,
          },
        });
      }
      if (url.pathname === "/api/auth/sign-in/email") {
        expect(JSON.parse(String(init?.body)).oauth_query).toBe("client_id=smoke_client_1&ba_param=client_id&sig=oksig");
        return Response.json(
          { url: `${origin}/oauth/consent?client_id=smoke_client_1&ba_param=client_id&sig=consig` },
          { headers: { "set-cookie": "better-auth.session_token=sess_smoke; Path=/; HttpOnly" } },
        );
      }
      if (url.pathname === "/api/auth/organization/set-active") {
        expect(JSON.parse(String(init?.body))).toEqual({organizationId:"org_smoke"});
        return Response.json({});
      }
      if (url.pathname === "/api/auth/get-session") return Response.json({
        user:{id:"smoke-reader",email:"smoke-reader@stockroom.example",emailVerified:true},
        session:{id:"sid_smoke_1",userId:"smoke-reader",activeOrganizationId:"org_smoke"},
      });
      if (url.pathname === "/api/auth/oauth2/consent") {
        const cookie = new Headers(init?.headers).get("cookie") ?? "";
        expect(cookie).toContain("better-auth.session_token=sess_smoke");
        return Response.json({
          url: `https://chatgpt.com/connector_platform_oauth_redirect?code=code_123&state=${encodeURIComponent(authorizeState)}`,
        });
      }
      if (url.pathname === "/api/auth/oauth2/token") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        tokenResource = params.get("resource") ?? "";
        return Response.json({ access_token: validToken, token_type: "Bearer" });
      }
      throw new Error(`Unexpected smoke auth path ${url.pathname}`);
    },
  });

  expect(authorizeScope).toBe("stockroom:read");
  expect(tokenResource).toBe(mcpUrl);
  expect(minted.accessToken).toBe(validToken);
  expect(minted.identity).toEqual({
    userId: "smoke-reader",
    organizationId: "org_smoke",
  });

  // Wrong audience (e.g. staging token replayed against production) is refused
  const wrongAudienceToken = buildJwtFixture({
    sub: "smoke-reader",
    org_id: "org_smoke",
    sid: "sid_smoke_2",
    aud: `https://learn-mcp-step-21${suffix ? "" : "-staging"}.${label}.workers.dev/mcp`,
    scope: "stockroom:read",
    exp: Math.floor(Date.now() / 1000) + 120,
  });
  await expect(
    mintReadOnlySmokeToken({
      origin,
      email: "smoke-reader@stockroom.example",
      password: "synthetic-smoke-password",
      fetchFn: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/auth/oauth2/register") {
          return Response.json({ client_id: "smoke_client_2" }, { status: 201 });
        }
        if (url.pathname === "/api/auth/oauth2/authorize") {
          authorizeState = url.searchParams.get("state") ?? "";
          return new Response(null, {
            status: 302,
            headers: {
              location: `${origin}/login?client_id=smoke_client_2&ba_param=client_id&sig=oksig`,
            },
          });
        }
        if (url.pathname === "/api/auth/sign-in/email") {
          return Response.json(
            { url: `${origin}/oauth/consent?client_id=smoke_client_2&ba_param=client_id&sig=consig` },
            { headers: { "set-cookie": "better-auth.session_token=sess_smoke2; Path=/; HttpOnly" } },
          );
        }
        if (url.pathname === "/api/auth/get-session") return Response.json({
          user:{id:"smoke-reader",email:"smoke-reader@stockroom.example",emailVerified:true},
          session:{id:"sid_smoke_2",userId:"smoke-reader",activeOrganizationId:"org_smoke"},
        });
        if (url.pathname === "/api/auth/oauth2/consent") {
          return Response.json({
            url: `https://chatgpt.com/connector_platform_oauth_redirect?code=code_456&state=${encodeURIComponent(authorizeState)}`,
          });
        }
        return Response.json({ access_token: wrongAudienceToken, token_type: "Bearer" });
      },
    }),
  ).rejects.toThrow(SmokeAuthError);

  await expect(
    mintReadOnlySmokeToken({
      origin,
      email: "",
      password: "synthetic-smoke-password",
    }),
  ).rejects.toThrow(SmokeAuthError);
});

it("survives delayed production approval past staging expiry by minting a fresh production token", async () => {
  vi.useFakeTimers();
  try {
    const startSec = 1_800_000_000;
    vi.setSystemTime(startSec * 1000);
    const seenTokensByWorker = new Map<string, string>();
    const activeTokens = new Map<string, { aud: string; exp: number }>();

    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const parsed = new URL(url);
      const origin = parsed.origin;
      const worker = parsed.hostname.split(".")[0]!;
      const resource = `${origin}/mcp`;
      const metadata = `${origin}/.well-known/oauth-protected-resource/mcp`;
      const issuer = `${origin}/api/auth`;

      if (parsed.pathname === "/health") {
        return Response.json({ ok: true, service: "learn-mcp-step-21", worker });
      }
      if (parsed.pathname === "/login") {
        return new Response('<form id="login-form"></form>', {
          headers: { "content-type": "text/html" },
        });
      }
      if (parsed.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({ resource, authorization_servers: [issuer] });
      }
      if (parsed.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/oauth2/authorize`,
          token_endpoint: `${issuer}/oauth2/token`,
        });
      }
      const authHeader = new Headers(init.headers).get("Authorization");
      if (!authHeader) {
        return new Response(null, {
          status: 401,
          headers: { "www-authenticate": `Bearer resource_metadata="${metadata}"` },
        });
      }
      const bearer = authHeader.replace(/^Bearer\s+/i, "");
      const meta = activeTokens.get(bearer);
      if (!meta || meta.aud !== resource || meta.exp <= Date.now() / 1000) {
        return new Response("Unauthorized", { status: 401 });
      }
      const body = JSON.parse(String(init.body));
      if (body.method === "tools/list") {
        return Response.json({
          result: {
            tools: [
              { name: "who_am_i", annotations: { readOnlyHint: true } },
              { name: "list_my_warehouses", annotations: { readOnlyHint: true } },
            ],
          },
        });
      }
      const structuredContent =
        body.params.name === "who_am_i"
          ? { role:"member",organizationId: "org_smoke", userId: "smoke-reader" }
          : {
              organizationId: "org_smoke",
              organizationName: "Stockroom Smoke",
              effectiveRole: "staff",
              warehouses: [{code:"WH-A",active:true,canWrite:false,accessKind:"permanent"}],
              summary: "ok",
            };
      return Response.json({ result: { structuredContent } });
    });

    const mintToken = async ({ origin }: { origin: string }) => {
      const worker = new URL(origin).hostname.split(".")[0]!;
      const exp = Math.floor(Date.now() / 1000) + 300;
      const aud = `${origin}/mcp`;
      const accessToken = buildJwtFixture({
        sub: "smoke-reader",
        org_id: "org_smoke",
        sid: `sid_${worker}_${exp}`,
        aud,
        scope: "stockroom:read",
        exp,
      });
      activeTokens.set(accessToken, { aud, exp });
      seenTokensByWorker.set(worker, accessToken);
      return {
        accessToken,
        identity: { userId: "smoke-reader", organizationId: "org_smoke" },
      };
    };

    await runSmoke(
      ["staging"],
      {
        ...settings,
        STOCKROOM_SMOKE_ORG:"org_smoke",
        STOCKROOM_SMOKE_EMAIL: "smoke-staging@stockroom.example",
        STOCKROOM_SMOKE_PASSWORD: "staging-smoke-password",
      },
      { mintToken },
    );

    // Advance clock 2 hours past staging token expiry before approving production
    vi.setSystemTime((startSec + 7200) * 1000);
    const expiredStagingToken = seenTokensByWorker.get("learn-mcp-step-21-staging")!;
    expect(activeTokens.get(expiredStagingToken)!.exp).toBeLessThan(Date.now() / 1000);

    await runSmoke(
      ["production"],
      {
        ...settings,
        STOCKROOM_SMOKE_ORG:"org_smoke",
        STOCKROOM_SMOKE_EMAIL: "smoke-prod@stockroom.example",
        STOCKROOM_SMOKE_PASSWORD: "prod-smoke-password",
      },
      { mintToken },
    );

    const prodToken = seenTokensByWorker.get("learn-mcp-step-21")!;
    expect(prodToken).not.toBe(expiredStagingToken);
    expect(activeTokens.get(prodToken)!.aud).toBe(
      `https://learn-mcp-step-21.${label}.workers.dev/mcp`,
    );
  } finally {
    vi.useRealTimers();
  }
});

describe("production deployment receipt",()=>{
  const previous=crypto.randomUUID(), uploaded=crypto.randomUUID();
  const record={type:"deploy",version:1,worker_name:"learn-mcp-step-21",worker_name_overridden:false,version_id:uploaded};
  const line=JSON.stringify(record)+"\n";
  const env={PRODUCTION_CHECKED_VERSION:previous,PRODUCTION_DEPLOYED_VERSION:uploaded};

  it("matches the active production version to the successful CLI upload",()=>{
    const version=productionReceipt(line,previous);
    expect(version).toBe(uploaded);
    verifyProductionVersion({...env,PRODUCTION_DEPLOYED_VERSION:version},uploaded);
  });
  it("rejects a concurrent deployment even when it changed the active version",()=>{
    expect(()=>verifyProductionVersion(env,crypto.randomUUID())).toThrow();
  });
  it("rejects missing, ambiguous, malformed or wrong-target deployment receipts",()=>{
    for(const raw of ["",line+line,"{",JSON.stringify({...record,version_id:undefined}),
      JSON.stringify({...record,version_id:"bad"}),JSON.stringify({...record,worker_name:"learn-mcp-step-21-staging"}),
      JSON.stringify({...record,worker_name_overridden:true}),JSON.stringify({...record,type:"version-upload"})])
      expect(()=>productionReceipt(raw,previous)).toThrow();
    expect(()=>verifyProductionVersion({PRODUCTION_CHECKED_VERSION:previous},uploaded)).toThrow();
    expect(()=>verifyProductionVersion({PRODUCTION_DEPLOYED_VERSION:uploaded},uploaded)).toThrow();
  });
  it("rejects an unchanged production version at capture and postflight",()=>{
    expect(()=>productionReceipt(line,uploaded)).toThrow();
    expect(()=>verifyProductionVersion(env,previous)).toThrow();
    expect(()=>verifyProductionVersion({...env,PRODUCTION_CHECKED_VERSION:uploaded},uploaded)).toThrow();
  });
});
