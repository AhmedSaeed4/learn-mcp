import { plans } from "../src/billing/pricing";
import { afterEach, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { deploymentArgs, withBootstrapFile } from "../scripts/deploy.ts";
import { runSmoke } from "../scripts/smoke.ts";

const label = "foodninja2069";
const settings = { STOCKROOM_WORKERS_DEV_SUBDOMAIN: label };
afterEach(() => vi.unstubAllGlobals());

it.each(["staging", "production"])(
  "requires an authenticated %s smoke unless bootstrapping",
  async (mode) => {
    const args = [mode, "--check-config"];
    await expect(runSmoke(args, settings)).rejects.toThrow(
      "STOCKROOM_SMOKE_TOKEN",
    );
    await runSmoke(args, { ...settings, STOCKROOM_BOOTSTRAP_RELEASE: "true" });
  },
);

it.each(["staging", "production"])(
  "checks %s health, login, OAuth and read-only MCP headers offline",
  async (mode) => {
    const worker = "learn-mcp-step-20" + (mode === "staging" ? "-staging" : "");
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
    const profile = { organizationId: "fixture", userId: "manager" };
    let wrongPeriod = false;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(init.redirect).toBe("error");
      expect(new URL(url).origin).toBe(origin);
      paths.push(new URL(url).pathname);
      if (url === origin + "/health")
        return Response.json({
          ok: true,
          service: "learn-mcp-step-20",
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
      const names = ["who_am_i", "open_sales_dashboard"];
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
              version: 1,
              asOf: new Date().toISOString(),
              panels: [
                {
                  kind: "kpi",
                  filters: {
                    ...body.params.arguments.panels[0],
                    ...(wrongPeriod && {
                      period: { dateFrom: "2000-01-01", dateTo: "2000-01-01" },
                    }),
                  },
                  currency: "USD",
                  totals: { revenue: 0, orderCount: 0, unitsSold: 0 },
                },
              ],
            };
      return Response.json({ result: { structuredContent } });
    });
    await runSmoke([mode], { ...settings, STOCKROOM_SMOKE_TOKEN: fixture });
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
    expect(calls).toEqual(["who_am_i", "open_sales_dashboard"]);
    const retry = () =>
      runSmoke([mode], { ...settings, STOCKROOM_SMOKE_TOKEN: fixture });
    profile.organizationId = "unrelated";
    await expect(retry()).rejects.toThrow("expected user and company");
    profile.organizationId = "fixture";
    profile.userId = "other-manager";
    await expect(retry()).rejects.toThrow("expected user and company");
    expect(calls.slice(2)).toEqual(["who_am_i", "who_am_i"]);
    profile.userId = "manager";
    wrongPeriod = true;
    await expect(retry()).rejects.toThrow("requested booked KPI");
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
      "Step 20 " + sha,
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
  const initial = {
    STOCKROOM_BOOTSTRAP_RELEASE: "true",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_RUN_ATTEMPT: "1",
    BOOTSTRAP_STRIPE: "sk_test_" + "c".repeat(32),
    BOOTSTRAP_WEBHOOK: "whsec_" + "d".repeat(32),
    BOOTSTRAP_AUTH: "a".repeat(32),
    BOOTSTRAP_HMAC: "b".repeat(32),
  };
  expect(withBootstrapFile({}, (extra) => extra)).toEqual([]);
  for (const invalid of [
    { BOOTSTRAP_STRIPE: "" },
    { BOOTSTRAP_WEBHOOK: "" },
    { BOOTSTRAP_STRIPE: "sk_live_" + "x".repeat(32) },
    { BOOTSTRAP_HMAC: "" },
    { BOOTSTRAP_AUTH: initial.BOOTSTRAP_HMAC },
    { GITHUB_EVENT_NAME: "push" },
    { STOCKROOM_BOOTSTRAP_RELEASE: "false" },
    { GITHUB_RUN_ATTEMPT: "2" },
  ])
    expect(() =>
      withBootstrapFile({ ...initial, ...invalid }, vi.fn()),
    ).toThrow("first-attempt bootstrap");
  const config = readFileSync("cloudflare.config.ts", "utf8");
  const required = [...config.matchAll(/(\w+):\s*bindings\.secret\(/g)]
    .map((m) => m[1])
    .sort();
  expect(required).toHaveLength(4);
  for (const mode of ["staging", "production"])
    withBootstrapFile({ ...initial, STOCKROOM_RELEASE_MODE: mode }, (extra) => {
      const data = JSON.parse(readFileSync(extra[1]!, "utf8"));
      expect(Object.keys(data).sort()).toEqual(required);
      expect(data.STRIPE_SECRET_KEY).toBe(initial.BOOTSTRAP_STRIPE);
      expect(data.STRIPE_WEBHOOK_SECRET).toBe(initial.BOOTSTRAP_WEBHOOK);
    });
  let file = "";
  expect(() =>
    withBootstrapFile(initial, (extra) => {
      expect(extra[0]).toBe("--secrets-file");
      file = extra[1]!;
      expect(existsSync(file)).toBe(true);
      throw new Error("simulated failure");
    }),
  ).toThrow("simulated failure");
  expect(existsSync(file)).toBe(false);
});

it("matches the immutable SQL catalogue and advisor price table", () => {
  const sql = readFileSync("db/migrations/0016_billing.sql", "utf8"),
    doc = readFileSync("BILLING.md", "utf8");
  for (const [code, p] of Object.entries(plans)) {
    expect(sql).toContain(
      `('${code}',${p.cents},${p.credits},'${p.product}','${p.price}')`,
    );
    expect(doc).toContain(
      `| ${code} | ${p.cents / 100} | ${p.credits.toLocaleString("en-US")} | ${p.product} | ${p.price} |`,
    );
  }
});
