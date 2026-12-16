import { expect, it } from "vitest";
import { isReadOnlyBearerToken, readMcpResponse } from "../scripts/mcp-release-checks.ts";

const endpoint = "https://example-staging.workers.dev/mcp";
const now = 1_800_000_000;
const token = (overrides: Record<string, unknown> = {}) => [
  "fixture",
  Buffer.from(JSON.stringify({ sub: "user", org_id: "company", sid: "session", aud: endpoint, scope: "stockroom:read", exp: now + 3600, ...overrides })).toString("base64url"),
  "fixture",
].join(".");

it("accepts an unexpired read-only bearer token for the intended MCP audience", () => {
  expect(isReadOnlyBearerToken(token(), endpoint, now)).toBe(true);
  expect(isReadOnlyBearerToken(token({ aud: [endpoint] }), endpoint, now)).toBe(true);
});

it.each([
  ["a missing company", () => token({ org_id: undefined })],
  ["an empty user", () => token({ sub: " " })],
  ["a missing session", () => token({ sid: undefined })],
  ["an expired token", () => token({ exp: now })],
  ["the wrong audience", () => token({ aud: "https://example-production.workers.dev/mcp" })],
  ["multiple audiences", () => token({ aud: [endpoint, "https://other.example/mcp"] })],
  ["a pasted scheme", () => "Bearer " + token()],
  ["trailing whitespace", () => token() + "\n"],
  ["a DPoP-bound token", () => token({ cnf: { jkt: "fixture" } })],
  ["a write scope", () => token({ scope: "stockroom:read stockroom:write" })],
] as const)("rejects %s", (_label, fixture) => {
  expect(isReadOnlyBearerToken(fixture(), endpoint, now)).toBe(false);
});

it("reads an MCP JSON response", async () => {
  const reply = { jsonrpc: "2.0", id: 1, result: {} };
  await expect(readMcpResponse(Response.json(reply), 1)).resolves.toEqual(reply);
});

it("reads a chunked, multiline SSE reply and skips heartbeats and other messages", async () => {
  const encoder = new TextEncoder();
  const chunks = [
    ": keepalive\r\n\r\n",
    'data: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n',
    'data: {"jsonrpc":"2.0",\r',
    '\ndata: "id":1,"result":{}}\r\n\r\n',
  ];
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); },
    cancel() { cancelled = true; },
  });
  const response = new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
  await expect(readMcpResponse(response, 1)).resolves.toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  expect(cancelled).toBe(true);
});

it("rejects an event stream that ends without the requested reply", async () => {
  const response = new Response(": keepalive\n\n", { headers: { "Content-Type": "text/event-stream" } });
  await expect(readMcpResponse(response, 1)).rejects.toThrow("ended before the reply");
});

it("checks the canonical README and excludes evidence-only changes from deployment",async()=>{
  const {readFileSync:read}=await import("node:fs");
  const {createHash}=await import("node:crypto");
  const ci=read("../.github/workflows/step-21-ci.yml","utf8");
  const text=read("README.md","utf8").replaceAll("\r\n","\n");
  const hash=(value:string)=>createHash("sha256").update(value.replaceAll("\r\n","\n")).digest("hex");
  const original="3923948ffd0962ac899ac2488a9bd4e07558d1d0f2ef81465cd8e65e4d55ca25";
  const semester="d011379a57dd79fff6349000b187bd6cc70e77e3f70d57a5151fa28965881bc7";
  const approved=[original,semester];
  for(const digest of approved) expect(ci).toContain(digest.toUpperCase());
  expect(ci).toContain('if [[ "$ACTUAL" != "$ORIGINAL" && "$ACTUAL" != "$SEMESTER" ]]; then');
  expect(ci).toContain("sed 's/\\r$//'");
  expect(approved).toContain(hash(text));
  expect(hash(text.replaceAll("\n","\r\n"))).toBe(hash(text));
  expect(approved).not.toContain(hash(text+"edit"));
  const evidence=new RegExp(ci.match(/grep -vE '([^']+)'/)![1]!);
  for(const path of ["NOTES.md","claude.png","chatgpt.png","evals/prompts.json","screenshots/mobile.png"])
    expect(evidence.test("step-21-capstone-mcp-app/"+path)).toBe(true);
  for(const path of ["src/index.ts","widgets/icon.png","db/migrations/0008.sql","package-lock.json"])
    expect(evidence.test("step-21-capstone-mcp-app/"+path)).toBe(false);
  expect(ci).not.toContain("inputs.bootstrap");
});
