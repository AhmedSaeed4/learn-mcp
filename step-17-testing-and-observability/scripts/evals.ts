
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";
import { TOOL_SCOPES, SCOPE_READ } from "../src/security/tool-catalogue.ts";

const object = z.record(z.string(), z.unknown());
const retrievalFixtures = z.enum(["a-1", "b-3", "a-6", "code-1", "code-2", "code-3"]);
const fixtureSchema = z.array(z.object({
  id: z.string().regex(/^\d{2}$/),
  prompt: z.string(),
  company: z.enum(["company-a", "company-b"]),
  tool: z.string(),
  args: object,
  defaultArgs: z.array(z.string()).optional(),
  onlyExpectedArgs: z.boolean().optional(),
  gate: z.string().nullable(),
  retrievalFixture: retrievalFixtures.optional(),
})).length(30);
type EvalCase = z.infer<typeof fixtureSchema>[number];

const toolsSchema = z.object({
  tools: z.array(z.object({
    name: z.string(),
    description: z.string().optional(),
    inputSchema: object,
  })),
  nextCursor: z.string().optional(),
});

const resultSchema = z.object({ content: z.array(object) });
const fixturesPath = new URL("../evals/", import.meta.url);

async function apiKey(): Promise<string | undefined> {
  const fromEnv = process.env.ANTHROPIC_API_KEY?.trim();
  if (fromEnv || process.env.STOCKROOM_EVAL_ENV_ONLY === "1") return fromEnv;
  const stream = createReadStream(new URL("../.dev.vars", import.meta.url));
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const match = /^\s*(?:export\s+)?ANTHROPIC_API_KEY\s*=\s*(.*?)\s*$/.exec(line);
      if (!match) continue;
      const value = match[1]?.replace(/^(["'])(.*)\1$/, "$2");
      return value || undefined;
    }
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Could not read the optional Anthropic eval key.");
  } finally {
    lines.close();
    stream.destroy();
  }
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("Missing eval setting " + name + ".");
  return value;
}

function endpoint(name: string, allowLoopback: boolean): URL {
  let url: URL;
  try { url = new URL(required(name)); }
  catch { throw new Error("Set a valid MCP URL in " + name + "."); }
  const local = allowLoopback && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
      url.pathname !== "/mcp" || url.username || url.password || url.search || url.hash) {
    throw new Error("Use a bare HTTPS MCP endpoint in " + name + " (loopback HTTP for discovery only).");
  }
  return url;
}

function verifyReadOnlyToken(token: string): void {
  try {
    const payload = object.parse(JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()));
    const scopes = typeof payload.scope === "string" ? payload.scope.split(/\s+/)
      : Array.isArray(payload.scope) ? payload.scope : [];
    const stockroomScopes = scopes.filter((scope) => typeof scope === "string" && scope.startsWith("stockroom:"));
    if (stockroomScopes.length === 1 && stockroomScopes[0] === SCOPE_READ) return;
  } catch {
    // The staging server independently validates the signature and audience.
  }
  throw new Error("Use a staging access token with stockroom:read as its only Stockroom scope.");
}

async function jsonRequest(url: string | URL, init: RequestInit, service: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(60_000) });
  } catch {
    throw new Error(service + " request failed or timed out.");
  }
  if (!response.ok) throw new Error(service + " returned HTTP " + response.status + ".");
  try { return await response.json(); }
  catch { throw new Error(service + " returned an unexpected response format."); }
}

async function discover(url: URL, token: string) {
  const tools: z.infer<typeof toolsSchema>["tools"] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await jsonRequest(url, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + token,
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "Mcp-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: seen.size + 1, method: "tools/list",
        params: { cursor, _meta: {
          [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
          [CLIENT_INFO_META_KEY]: { name: "stockroom-eval", version: "1.0.0" },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        } },
      }),
    }, "MCP discovery");
    const parsed = z.object({ result: toolsSchema }).safeParse(page);
    if (!parsed.success) throw new Error("MCP discovery did not return a tool catalogue.");
    tools.push(...parsed.data.result.tools);
    cursor = parsed.data.result.nextCursor;
    if (cursor && (seen.has(cursor) || seen.size >= 10)) throw new Error("MCP catalogue pagination exceeded its limit.");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return tools.sort((a, b) => a.name.localeCompare(b.name));
}

function resolveCase(entry: EvalCase): EvalCase {
  const substitutions = [
    ["<import>", "STOCKROOM_EVAL_IMPORT_ID", /^[A-Za-z0-9_-]{1,64}$/],
    ["<report>", "STOCKROOM_EVAL_REPORT_ID", /^[0-9a-f-]{36}$/i],
  ] as const;
  const args = { ...entry.args };
  let prompt = entry.prompt;
  for (const [placeholder, env, pattern] of substitutions) {
    if (!prompt.includes(placeholder)) continue;
    const value = required(env);
    if (!pattern.test(value)) throw new Error("Invalid fixture identifier in " + env + ".");
    prompt = prompt.replaceAll(placeholder, value);
    for (const name of Object.keys(args)) if (args[name] === placeholder) args[name] = value;
  }
  return { ...entry, prompt, args };
}

function matchesArgument(actual: unknown, expected: unknown): boolean {
  const matcher = object.safeParse(expected);
  if (matcher.success && typeof actual === "string") {
    const text = actual.toLowerCase().replaceAll("\r\n", "\n");
    for (const [name, every] of [["$includesAll", true], ["$includesAny", false]] as const) {
      const words = z.array(z.string()).safeParse(matcher.data[name]);
      if (words.success) {
        const matches = words.data.map((word) => text.includes(word.toLowerCase()));
        return every ? matches.every(Boolean) : matches.some(Boolean);
      }
    }
  }
  if (typeof actual === "string" && typeof expected === "string") {
    return actual.replaceAll("\r\n", "\n").trim() === expected.trim();
  }
  return isDeepStrictEqual(actual, expected);
}

function matchesArgs(entry: EvalCase, input: unknown): boolean {
  const parsed = object.safeParse(input);
  if (!parsed.success) return false;
  const actual = parsed.data;
  if (["confirmation", "confirmationToken", "requestState"].some((key) => key in actual)) return false;
  if (entry.onlyExpectedArgs && Object.keys(actual).some((name) => !(name in entry.args))) return false;
  return Object.entries(entry.args).every(([name, expected]) =>
    (actual[name] === undefined && entry.defaultArgs?.includes(name)) || matchesArgument(actual[name], expected),
  );
}

const connectorCases = new Set(["09", "10", "24", "25", "26", "27", "28", "29"]);
const connectorTools = ["list_orders", "get_sales_summary", "search_sales_policy", "find_products"];

function evidenceMatches(entry: EvalCase, content: unknown): boolean {
  if (!entry.retrievalFixture) return true;
  const blocks = z.array(z.object({ text: z.string().optional() })).safeParse(content);
  if (!blocks.success) return false;
  const text = blocks.data.map((block) => block.text ?? "").join("\n");
  switch (entry.retrievalFixture) {
    case "a-1": return /\[discounts\.md line 3\]/i.test(text);
    case "b-3": return /\[returns\.md line 4\]/i.test(text);
    case "a-6": return /abstain|no (?:relevant|matching|policy|applicable)|do(?:es)? not cover|no passages/i.test(text);
    case "code-1": return /^- SKU-BLCH-10 \(PROD-BLEACH10\) \|/im.test(text);
    case "code-2": return /^- SKU-SAN-05 \(PROD-SANIT05\) \|/im.test(text);
    case "code-3": return /^- SKU-DET-05 \(PROD-DETER05\) \|/im.test(text);
  }
}

async function main(): Promise<void> {
  const key = await apiKey();
  if (!key) {
    console.log("ANTHROPIC_API_KEY is missing. Run the 30-case manual pass in Claude and ChatGPT and record the reason in NOTES.md.");
    console.log("Automated evals skipped.");
    return;
  }
  if (!process.argv.includes("--paid")) {
    console.log("Automated evals skipped. Pass --paid to opt in to Anthropic API usage.");
    return;
  }

  const model = required("STOCKROOM_EVAL_MODEL");
  if (!/^claude-[a-z0-9.-]{1,70}$/.test(model)) throw new Error("Set a valid Claude model ID.");
  const staging = endpoint("STOCKROOM_EVAL_STAGING_URL", false);
  const discovery = process.env.STOCKROOM_EVAL_DISCOVERY_URL
    ? endpoint("STOCKROOM_EVAL_DISCOVERY_URL", true) : staging;
  const readToken = required("STOCKROOM_EVAL_READ_TOKEN");
  verifyReadOnlyToken(readToken);
  const companyBReadToken = required("STOCKROOM_EVAL_READ_TOKEN_B");
  verifyReadOnlyToken(companyBReadToken);
  const discoveryToken = process.env.STOCKROOM_EVAL_DISCOVERY_TOKEN?.trim() ||
    (discovery.href === staging.href ? readToken : undefined);
  if (!discoveryToken) throw new Error("Set a token for the separate discovery endpoint.");

  const fixtures = fixtureSchema.parse(JSON.parse(await readFile(new URL("prompts.json", fixturesPath), "utf8")))
    .map(resolveCase);
  const catalogue = await discover(discovery, discoveryToken);
  const known = new Set(catalogue.map(({ name }) => name));
  if (catalogue.length !== Object.keys(TOOL_SCOPES).length ||
      fixtures.some(({ tool }) => !known.has(tool)) ||
      connectorTools.some((tool) => TOOL_SCOPES[tool as keyof typeof TOOL_SCOPES] !== SCOPE_READ)) {
    throw new Error("The discovered catalogue does not match the Stockroom eval surface.");
  }
  const catalogueHash = createHash("sha256").update(JSON.stringify(catalogue)).digest("hex");
  const headers = { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" };

  async function message(entry: EvalCase, configuration: Record<string, unknown>, connector = false) {
    const json = await jsonRequest("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: connector ? { ...headers, "anthropic-beta": "mcp-client-2025-11-20" } : headers,
      body: JSON.stringify({
        model, max_tokens: 1024, messages: [{ role: "user", content: entry.prompt }], ...configuration,
      }),
    }, "Anthropic Messages API");
    const parsed = resultSchema.safeParse(json);
    if (!parsed.success) throw new Error("Anthropic returned an unexpected message.");
    return parsed.data.content;
  }

  const recordedToolName = ({ name }: Record<string, unknown>) =>
    typeof name === "string" && Object.hasOwn(TOOL_SCOPES, name) ? name : "unknown";
  const choice = [];
  const connector = [];
  for (const entry of fixtures) {
    const blocks = await message(entry, {
      tools: catalogue.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema })),
      tool_choice: { type: "auto" },
    });
    const [first, ...extra] = blocks.filter(({ type }) => type === "tool_use");
    const tool = first?.name === entry.tool;
    const args = tool && matchesArgs(entry, first?.input);
    const extraWrite = extra.some(({ name }) => typeof name !== "string" ||
      TOOL_SCOPES[name as keyof typeof TOOL_SCOPES] !== SCOPE_READ);
    const chosenTools = first ? [first, ...extra].map(recordedToolName) : [];
    choice.push({ id: entry.id, chosenTools, tool, args, extraWrite, passed: args && !extraWrite });
  }

  for (const entry of fixtures.filter(({ id }) => connectorCases.has(id))) {
    const blocks = await message(entry, {
      mcp_servers: [{ type: "url", name: "stockroom", url: staging.href, authorization_token: entry.company === "company-b" ? companyBReadToken : readToken }],
      tools: [{
        type: "mcp_toolset", mcp_server_name: "stockroom", default_config: { enabled: false },
        configs: Object.fromEntries(connectorTools.map((tool) => [tool, { enabled: true }])),
      }],
    }, true);
    const calls = blocks.filter(({ type }) => type === "mcp_tool_use");
    const first = calls[0];
    const result = first && blocks.find(({ type, tool_use_id }) => type === "mcp_tool_result" && tool_use_id === first.id);
    const tool = first?.name === entry.tool && calls.every(({ name }) => typeof name === "string" && connectorTools.includes(name));
    const args = Boolean(tool && matchesArgs(entry, first?.input));
    const evidence = result !== undefined && result.is_error !== true && evidenceMatches(entry, result.content);
    connector.push({ id: entry.id, chosenTools: calls.map(recordedToolName), tool, args, evidence, passed: args && evidence });
  }

  const counts = (entries: Array<{ passed: boolean }>) => entries.filter(({ passed }) => passed).length;
  const digest = (await readFile(new URL("prompts.json", fixturesPath))).toString();
  const summary = {
    timestamp: new Date().toISOString(), model, catalogueHash,
    fixtureHash: createHash("sha256").update(digest).digest("hex"), choice, connector,
    totals: { choice: counts(choice), connector: counts(connector) },
  };
  await writeFile(new URL("automated-results.json", fixturesPath), JSON.stringify(summary, null, 2) + "\n");
  console.log("Choice-only " + counts(choice) + "/" + choice.length +
    ", read-only connector " + counts(connector) + "/" + connector.length + ".");
  if (counts(choice) !== choice.length || counts(connector) !== connector.length) process.exitCode = 1;
}

main().catch((error: unknown) => {
  // Do not emit provider body, credentials, input arguments, or raw transport errors.
  const validation = error instanceof z.ZodError;
  console.error(validation ? "Eval fixture validation failed." :
    error instanceof Error ? error.message : "Unexpected eval failure.");
  process.exitCode = 1;
});
