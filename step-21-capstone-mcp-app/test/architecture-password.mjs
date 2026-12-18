// Run from Step 21. Exercise the actual checker against disposable source trees.
// No implementation is imported or executed. The source snippets are parser fixtures.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = mkdtempSync(join(tmpdir(), "step21-a2-"));
const checker = resolve("scripts/check-architecture.mjs");
function put(file, source) {
  const destination = join(root, file);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, source);
}

const owner = `import { APIError } from "better-auth/api";

async function routePassword(env: Env, password: string, hash: string | undefined, expiresAt: number) {
  try {
    const passwordLanes = [
      env.PASSWORD_KDF.getByName("password-v1-0"),
      env.PASSWORD_KDF.getByName("password-v1-1"),
    ] as const;
    const [a, b] = await Promise.all([passwordLanes[0].available(), passwordLanes[1].available()]);
    if (typeof a !== "boolean" || typeof b !== "boolean" || (!a && !b) || Date.now() >= expiresAt) return null;
    const slot = a && b ? crypto.getRandomValues(new Uint8Array(1))[0] % 2 : a ? 0 : 1;
    if (hash === undefined) return await passwordLanes[slot].derive(password, expiresAt);
    return await passwordLanes[slot].matches(hash, password, expiresAt);
  } catch {
    return null;
  }
}

export function passwordHooks(env: Env) {
  let pending = false;
  const stored = /^[a-f0-9]{32}:[a-f0-9]{128}$/;
  function unavailable(): never {
    throw new APIError("SERVICE_UNAVAILABLE", { message: "Password service unavailable" });
  }
  async function bounded(password: string, hash?: string) {
    if (password.length > 128) throw new APIError("BAD_REQUEST");
    if (pending) return unavailable();
    const expiresAt = Date.now() + 1500;
    pending = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = routePassword(env, password, hash, expiresAt);
      const settled = work.finally(() => { pending = false; });
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Deadline")), Math.max(0, expiresAt - Date.now()));
      });
      const result = await Promise.race([settled, deadline]);
      if (Date.now() >= expiresAt) return unavailable();
      return result;
    } catch {
      return unavailable();
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  return {
    async hash(password: string) {
      const result = await bounded(password);
      return typeof result === "string" && stored.test(result) ? result : unavailable();
    },
    async verify(input: {hash: string; password: string}) {
      if (typeof input.hash !== "string" || !stored.test(input.hash)) return false;
      const result = await bounded(input.password, input.hash);
      return typeof result === "boolean" ? result : unavailable();
    },
  };
}`;
const auth = `import { passwordHooks } from "./password-rpc";
export function createAuth(env: Env, baseURL: string) {
  const secret = requireAuthSecret(env);
  return betterAuth({
    secret, baseURL, database: env.AUTH_DB,
    emailAndPassword: { enabled: true, password: passwordHooks(env) },
  });
}`;
const user = "export function getUserStateStub(env: Env, caller: Caller) { " +
  "return env.USER_STATE.getByName(getUserStateObjectName(caller)); }";
function verify(label, badFile, helper = owner, caller = auth, tenant = user) {
  put("src/auth/better-auth.ts", caller);
  rmSync(join(root, "src/auth/password-rpc.ts"), { force: true });
  if (helper) put("src/auth/password-rpc.ts", helper);
  put("src/durable-objects/user-state.ts", tenant);
  const run = spawnSync(process.execPath, [checker], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, badFile ? 1 : 0, label + ": " + run.stderr);
  if (badFile) assert.ok(run.stderr.includes("A2 src/" + badFile + ":"), label + ": " + run.stderr);
  console.log("PASS", label);
}

try {
  put("tsconfig.json", '{"include":["src/**/*.ts"]}');
  put("widgets/tsconfig.json", '{"include":["**/*.ts"]}');
  for (const file of [
    "src/index", "src/server", "src/access/rules", "src/access/guard",
    "src/db/client", "src/db/access", "src/db/migrate", "src/db/seed", "src/tenant/router",
    "src/tenant/helpers", "src/security/confirmations", "src/widgets/example", "src/queues/example",
    "src/telemetry/example", "src/tools/example", "widgets/shared/useMcpWidget",
    "test/tenancy/cross-tenant.test", "cloudflare.config", "scripts/example",
  ]) put(file + ".ts", "export {};");
  verify("existing tenant site only", null, "", "export {};");
  verify("lazy private password hooks", null);
  verify("independent wrapper changes", null, owner
    .replace("password.length > 128", "typeof password !== 'string' || password.length > 128")
    .replace("!stored.test(input.hash)", "input.hash.length !== 161 || !stored.test(input.hash)")
    .replace("if (pending)", "if (pending || password.length === 0)")
    .replace("Date.now() + 1500", "Date.now() + 1000"));
  verify("compact assignment", null, owner.replace("passwordLanes = ", "passwordLanes="));
  verify("comments and whitespace", null, owner.replace("env.PASSWORD_KDF", "env /* local */ . PASSWORD_KDF")
    .replace("slot =", "slot\n ="), auth.replace("password: passwordHooks(env)", "password :passwordHooks( env )"),
    user.replace("env.USER_STATE", "env . USER_STATE"));
  const helper = "auth/password-rpc.ts";
  const caller = "auth/better-auth.ts";
  for (const [label, from, to] of [
    ["caller dispatch slot", "routePassword(env, password, hash, expiresAt);", "routePassword(env, password, hash, expiresAt, input.slot);"],
    ["unbounded enqueue", "if (pending)", "waiting.push(password); if (pending)"],
    ["spin until free", "if (pending)", "while (pending) {} if (pending)"],
    ["direct fallback", "if (pending) return unavailable();", "if (pending) return hashPassword(password);"],
    ["import fallback", "if (pending)", 'await import("better-auth/crypto"); if (pending)'],
    ["caller slot", "hash, expiresAt);", "hash, expiresAt, input.lane);"],
    ["credential probe", ".available()", ".available(password)"],
    ["ignore idle lane", ": a ? 0 : 1", ": 0"],
    ["return tuple", "return null;", "return passwordLanes;"],
    ["wrapper stub", "if (pending)", "const stub = passwordLanes[0]; if (pending)"],
    ["callback injection", "const work = routePassword", "forward(routePassword); const work = routePassword"],
    ["alias owner", "if (pending)", "const alias = routePassword; if (pending)"],
    ["export private route", "async function routePassword", "export async function routePassword"],
    ["alias binding", "if (pending)", "const alias = env; if (pending)"],
    ["escape wrapper", "if (pending)", "forward(bounded); if (pending)"],
    ["automatic retry", "return unavailable();", "return bounded(password, hash);"],
    ["second dispatch", "const settled =", "routePassword(env, password, hash, expiresAt); const settled ="],
    ["extra RPC", "return null;", "return passwordLanes[0].derive(password, expiresAt);"],
    ["loop dispatch", "const work = routePassword(env, password, hash, expiresAt);", "while (true) { const work = routePassword(env, password, hash, expiresAt); }"],
    ["foreign owner", "env.PASSWORD_KDF", "other.PASSWORD_KDF"],
    ["foreign binding", "PASSWORD_KDF", "USER_STATE"],
    ["third key", "v1-0", "v1-2"],
    ["duplicate key", "v1-1", "v1-0"],
    ["password as key", '"password-v1-0"', "password"],
    ["request as key", '"password-v1-0"', "request.email"],
    ["computed binding", "env.PASSWORD_KDF", 'env["PASSWORD_KDF"]'],
    ["dynamic routing", '"password-v1-0"', '"password-v1-" + slot'],
    ["alternate ID", "getByName", "idFromName"],
    ["unguarded lookup", "try {", "env.PASSWORD_KDF.getByName(password); try {"],
    ["selector override", "crypto.getRandomValues(new Uint8Array(1))[0]", "password.length"],
    ["direct selection", "[slot]", "[request.lane]"],
    ["return stub", "return await passwordLanes[slot].derive(password, expiresAt)", "return passwordLanes[slot]"],
    ["forward stub", "return await passwordLanes[slot].derive(password, expiresAt)", "return send(passwordLanes[slot])"],
    ["receiver name", "env.PASSWORD_KDF", "namespace"],
    ["catch leaks error", "catch {\n    return null;\n  }", "catch (error) { throw error; }"],
  ]) {
    const changed = owner.replace(from, to);
    assert.notEqual(changed, owner, label);
    verify(label, helper, changed);
  }
  for (const bad of [
    "return passwordLanes[Number(new URL(baseURL).searchParams.get('lane'))];",
    "return (password: string) => passwordLanes[password.length % 2].derive(password);",
    "const alias = passwordLanes; return alias;",
    "const [stub] = passwordLanes;",
    "return passwordLanes;",
    "forward(passwordLanes);",
    "const {derive} = passwordLanes[0];",
  ]) {
    verify("inside owner " + bad, helper, owner.replace("const slot =", bad + " const slot ="));
    const eager = owner.slice(owner.indexOf("const passwordLanes"), owner.indexOf("const slot"));
    verify("inside createAuth " + bad, caller, owner, auth.replace("const secret", eager + bad + " const secret"));
  }
  for (const bad of ["const alias = env.PASSWORD_KDF;", "const {PASSWORD_KDF: alias} = env;",
    "const lookup = env.PASSWORD_KDF.getByName;", "env.PASSWORD_KDF.newUniqueId();",
    "namespace.getByName(input);", "return passwordHooks;", "external(passwordHooks);"]) {
    verify(bad, caller, owner, auth.replace("const secret", bad + " const secret"));
  }
  verify("namespace import", caller, owner, 'import * as other from "../auth/password-rpc.ts";');
  verify("wrong hook argument", caller, owner, auth.replace("passwordHooks(env)", "passwordHooks(other)"));
  verify("tenant bypass", "durable-objects/user-state.ts", owner, auth,
    user.replace("getUserStateObjectName(caller)", "request.email"));
} finally {
  rmSync(root, { recursive: true, force: true });
}
