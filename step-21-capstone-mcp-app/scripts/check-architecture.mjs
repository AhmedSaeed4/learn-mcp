
import fs from "node:fs";
import path from "node:path";
import * as ts from "typescript/unstable/ast";
import { createScanner, skipTrivia } from "typescript/unstable/ast/scanner";
import { API } from "typescript/unstable/sync";
import { isAuthorityIdProperty } from "./architecture-rules.ts";

// Check source declarations and literal imports. Computed module names, aliases
// assembled at runtime and data-dependent authorization require runtime tests.
const root = process.cwd();
const slash = (value) => value.split(path.sep).join("/");
const violations = new Set();
const trees = [
  "src", "src/access", "src/auth", "src/db", "src/durable-objects",
  "src/queues", "src/security",
  "src/tenant", "src/tools", "src/widgets",
  "src/telemetry", "widgets", "scripts", "test",
];
const files = [
  "src/index.ts", "src/server.ts", "src/access/rules.ts", "src/access/guard.ts",
  "src/db/client.ts", "src/db/access.ts", "src/db/migrate.ts", "src/db/seed.ts",
  "src/tenant/router.ts", "src/tenant/helpers.ts", "src/auth/better-auth.ts",
  "src/security/confirmations.ts", "src/durable-objects/user-state.ts",
  "widgets/shared/useMcpWidget.ts",
  "test/tenancy/cross-tenant.test.ts", "cloudflare.config.ts",
];
const admin = new Set(["src/db/migrate.ts", "src/db/seed.ts"]);
const cliOnly = new Set(["DATABASE_URL", "OWNER_DATABASE_URL"]);
const secretOwners = new Map([
  ["BETTER_AUTH_SECRET", "src/auth/better-auth.ts"],
  ["REQUEST_STATE_HMAC_SECRET", "src/security/confirmations.ts"],
]);
const driver = /^(?:pg(?:-native|-cloudflare)?|postgres|@neondatabase\/serverless)(?:\/|$)/;
const browserDependencies = /^(?:react|react-dom\/client|@modelcontextprotocol\/ext-apps(?:\/react)?)$/;
const databases = new Set([ "runWithOpenedPgClient", "withDirectPgClient", "withHyperdriveClient", "forTenant"]);

function tree(folder) {
  const absolute = path.resolve(root, folder);
  const entries = fs.readdirSync(absolute, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  if (!entries.length) throw new Error(folder + " is empty.");
  const sources = [];
  for (const entry of entries) {
    const relative = folder + "/" + entry.name;
    if (relative === "src/widgets/generated") continue;
    if (entry.isSymbolicLink()) throw new Error(relative + " is a symlink.");
    if (entry.isDirectory()) sources.push(...tree(relative));
    else if (/\.(?:ts|tsx|mts|mjs)$/.test(relative)) sources.push(relative);
  }
  return sources;
}

function nonempty(file) {
  const absolute = path.resolve(root, file);
  if (!fs.lstatSync(absolute).isFile()) throw new Error(file + " is not a regular file.");
  const contents = fs.readFileSync(absolute, "utf8");
  if (!contents.trim()) throw new Error(file + " is empty.");
  return contents;
}

const stringLiteral = (node) => ts.isStringLiteral(node) || node.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral;
const forEachChild = (node, visit) => ts.visitEachChild(node, (child) => { visit(child); return child; });

function nameOf(node) {
  if (node && (ts.isIdentifier(node) || stringLiteral(node))) return node.text;
  if (node && ts.isComputedPropertyName(node)) return nameOf(node.expression);
  return undefined;
}

function memberName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && stringLiteral(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
  return undefined;
}

const entrypoint = /^src\/(?:index|server)(?:\.|$)/;

function isLayerEntry(target) {
  return entrypoint.test(target) || target.startsWith("src/tools/");
}

// A2: compare token sequences within approved AST sites. Trivia is irrelevant,
// but identifiers, operators, literal values and statement boundaries matter.
function tokens(source) {
  const scanner = createScanner(true, undefined, source);
  const result = [];
  while (scanner.getTokenEnd() < source.length) {
    if (scanner.scan() === ts.SyntaxKind.EndOfFile) break;
    result.push(scanner.getTokenText());
  }
  return JSON.stringify(result);
}

function objectSites(file, src, content, report) {
  const allowed = new Set();
  const matches = (node, source) => node && tokens(content.slice(node.pos, node.end)) === tokens(source);
  function allow(node) {
    allowed.add(node.pos + ":" + node.end);
    forEachChild(node, allow);
  }

  if (file === "src/auth/password-rpc.ts") {
    // Only this non-exported function may see the stubs. Keep validation,
    // admission bookkeeping and caller deadlines outside its grammar.
    const [api, route, factory] = src.statements;
    const header = (fn, signature) => fn && ts.isFunctionDeclaration(fn) && fn.body &&
      tokens(content.slice(fn.pos, fn.body.pos)) === tokens(signature);
    const guarded = route?.body?.statements?.[0];
    const work = guarded?.tryBlock?.statements ?? [];
    const privateRoute = src.statements.length === 3 &&
      matches(api, 'import { APIError } from "better-auth/api";') &&
      header(route, "async function routePassword(env: Env, password: string, hash: string | undefined, expiresAt: number)") &&
      route.body.statements.length === 1 && ts.isTryStatement(guarded) && !guarded.finallyBlock &&
      matches(guarded.catchClause, "catch { return null; }") && work.length === 6 &&
      matches(work[0], 'const passwordLanes = [env.PASSWORD_KDF.getByName("password-v1-0"), env.PASSWORD_KDF.getByName("password-v1-1"),] as const;') &&
      matches(work[1], "const [a, b] = await Promise.all([passwordLanes[0].available(), passwordLanes[1].available()]);") &&
      matches(work[2], 'if (typeof a !== "boolean" || typeof b !== "boolean" || (!a && !b) || Date.now() >= expiresAt) return null;') &&
      matches(work[3], "const slot = a && b ? crypto.getRandomValues(new Uint8Array(1))[0] % 2 : a ? 0 : 1;") &&
      matches(work[4], "if (hash === undefined) return await passwordLanes[slot].derive(password, expiresAt);") &&
      matches(work[5], "return await passwordLanes[slot].matches(hash, password, expiresAt);");

    // Permit only one direct dispatch site inside bounded's outer try and
    // one direct call per hook. Do not whitelist entire enclosing functions.
    const body = factory?.body?.statements ?? [];
    const wrappers = body.filter(s => header(s, "async function bounded(password: string, hash?: string)"));
    const wrapper = wrappers[0];
    const dispatch = (wrapper?.body.statements ?? []).filter(ts.isTryStatement)
      .flatMap(s => s.tryBlock.statements)
      .filter(s => matches(s, "const work = routePassword(env, password, hash, expiresAt);"));
    const hooks = body.at(-1);
    const methods = hooks?.expression?.properties ?? [];
    const site = (method, signature, statement) => {
      if (!method || !ts.isMethodDeclaration(method) || !method.body ||
          tokens(content.slice(method.pos, method.body.pos)) !== tokens(signature)) return;
      const calls = method.body.statements.filter(s => matches(s, statement));
      if (calls.length === 1) return calls[0];
    };
    const hash = site(methods[0], "async hash(password: string)", "const result = await bounded(password);");
    const verify = site(methods[1], "async verify(input: {hash: string; password: string})",
      "const result = await bounded(input.password, input.hash);");
    if (privateRoute && header(factory, "export function passwordHooks(env: Env)") &&
        wrappers.length === 1 && dispatch.length === 1 && hash && verify &&
        ts.isReturnStatement(hooks) && ts.isObjectLiteralExpression(hooks.expression) && methods.length === 2) {
      for (const node of [route, factory.name, factory.parameters[0], wrapper.name, dispatch[0], hash, verify]) allow(node);
    } else report("A2", src, "Password routing requires a private guarded owner and single-use hook sites.");
  }

  for (const fn of src.statements) {
    if (file !== "src/auth/better-auth.ts" && file !== "src/durable-objects/user-state.ts") break;
    if (!ts.isFunctionDeclaration(fn) || !fn.body || !matches(fn.parameters[0], "env: Env")) continue;
    const last = fn.body.statements.at(-1);
    if (!last || !ts.isReturnStatement(last) || !last.expression) continue;
    if (file === "src/durable-objects/user-state.ts" && fn.name?.text === "getUserStateStub" &&
        matches(last, "return env.USER_STATE.getByName(getUserStateObjectName(caller));")) allow(last);
    if (file !== "src/auth/better-auth.ts" || fn.name?.text !== "createAuth") continue;
    const call = last.expression;
    if (!ts.isCallExpression(call) || !matches(call.expression, "betterAuth") ||
        call.arguments.length !== 1 || !ts.isObjectLiteralExpression(call.arguments[0])) continue;
    const imported = src.statements.find(s => ts.isImportDeclaration(s) &&
      matches(s, 'import { passwordHooks } from "./password-rpc";'));
    if (!imported) continue;
    for (const option of call.arguments[0].properties) {
      if (!ts.isPropertyAssignment(option) || !matches(option.name, "emailAndPassword") ||
          !ts.isObjectLiteralExpression(option.initializer)) continue;
      for (const prop of option.initializer.properties) {
        if (ts.isPropertyAssignment(prop) && matches(prop, "password: passwordHooks(env)")) {
          allow(imported);
          allow(prop);
        }
      }
    }
  }
  return node => allowed.has(node.pos + ":" + node.end);
}

function inspect(file, program) {
  const content = nonempty(file);
  const absolute = path.resolve(root, file);
  const src = program.getSourceFile(absolute);
  if (!src) throw new Error(file + " was omitted by the TypeScript parser.");
  const lineAt = (position) => content.slice(0, position).split("\n").length;
  const browser = file.startsWith("widgets/");
  const runtime = file.startsWith("src/");
  const leafSchema = file.startsWith("src/tools/");
  const protocolHandler = /^src\/tools\//.test(file);
  const restrictedLayer = /^src\/(?:access|auth|db|tenant)\//.test(file);
  const platformLayer = /^src\/(?:durable-objects|queues|telemetry)\//.test(file);
  const locals = new Map();

  const report = (rule, node, message) => {
    const line = lineAt(skipTrivia(content, node.pos));
    violations.add(rule + " " + file + ":" + line + " " + message);
  };

  const approvedObjectSite = objectSites(file, src, content, report);

  function checkImport(node, specifier) {
    if (!specifier || !stringLiteral(specifier)) return;
    const value = specifier.text;
    if (driver.test(value) && file !== "src/db/client.ts") {
      report("A1", node, "Only src/db/client.ts may import the Postgres driver.");
      return;
    }
    const target = value.startsWith(".") ? slash(path.relative(root, path.resolve(root, path.dirname(file), value))) : value;
    if (browser && (value.startsWith(".") ? !target.startsWith("widgets/") : !browserDependencies.test(value))) {
      report("A4", node, "Browser widgets may import only browser widget code, React and MCP Apps APIs.");
    }
    if (runtime && (/^(?:scripts|test|widgets)\//.test(target) ||
        (!admin.has(file) && /^src\/db\/(?:seed|migrate)(?:\.|$)/.test(target)) ||
        (restrictedLayer && (isLayerEntry(target) || target.startsWith("src/widgets/"))) ||
        (platformLayer && (entrypoint.test(target) || target.startsWith("src/widgets/"))) ||
        (protocolHandler && entrypoint.test(target)))) {
      report("A4", node, "Import crosses the Worker layer boundary.");
    }
  }

  function schema(node, seen) {
    if (seen.has(node)) return;
    seen.add(node);
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const propertyName = ts.isPropertyAssignment(parent) && parent.name === node;
      if (!propertyName && locals.has(node.text)) schema(locals.get(node.text), seen);
    }
    if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
        isAuthorityIdProperty(nameOf(node.name) ?? "")) {
      report("A5", node, "Tenant and caller IDs are forbidden in tool input schemas.");
    }
    forEachChild(node, (child) => schema(child, seen));
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      checkImport(node, node.moduleSpecifier);
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      checkImport(node, node.moduleReference.expression);
    }
    if (ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword || nameOf(node.expression) === "require")) {
      checkImport(node, node.arguments[0]);
    }
    if (runtime) {
      const member = ts.isPropertyAccessExpression(node) ? node.name.text :
        ts.isElementAccessExpression(node) ? nameOf(node.argumentExpression) :
        ts.isBindingElement(node) ? nameOf(node.propertyName ?? node.name) : undefined;
      if (member && cliOnly.has(member)) report("A3", node, "Read CLI-only credentials outside the Worker graph.");
      if (member === "TENANT_KV" || member === "HYPERDRIVE_ENTERPRISE") {
        report("A2", node, "Inherited TENANT_KV and HYPERDRIVE_ENTERPRISE bindings are removed in Step 21.");
      }
      if (member && secretOwners.has(member) && file !== secretOwners.get(member)) {
        report("A3", node, "Read " + member + " through its owning security module.");
      }
      if (member === "connectionString" && !["src/db/client.ts", "src/tenant/router.ts"].includes(file)) {
        report("A3", node, "Only the database client and tenant router may inspect Hyperdrive connection strings.");
      }
      if (file === "src/auth/password-rpc.ts" && (
          ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node) ||
          ts.isWhileStatement(node) || ts.isDoStatement(node) ||
          ["push", "unshift", "enqueue", "set", "add"].includes(member) ||
          (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) ||
          (ts.isIdentifier(node) && ["require", "hashPassword", "verifyPassword", "scrypt",
            "scryptSync", "setInterval"].includes(node.text)))) {
        report("A2", node, "No loops, queue insertion, dynamic imports or direct password fallback in the RPC owner.");
      }
      if (!approvedObjectSite(node) && (
          ["getByName", "idFromName", "idFromString", "newUniqueId"].includes(member) ||
          ((ts.isIdentifier(node) || stringLiteral(node)) &&
            (["PASSWORD_KDF", "passwordLanes", "passwordHooks"].includes(node.text) ||
             (file === "src/auth/password-rpc.ts" && ["env", "routePassword", "bounded"].includes(node.text)) ||
             ["password-rpc", "password-rpc.ts", "password-rpc.js"].includes(node.text.split("/").at(-1)))))) {
        report("A2", node, "Only the approved tenant site and lazy private password hooks may resolve objects.");
      }
      if (ts.isIdentifier(node) && databases.has(node.text) &&
          file !== "src/db/client.ts" && !admin.has(file) &&
          !(file === "src/tenant/router.ts" && node.text === "forTenant")) {
        report("A1", node, "Use withTenantDb for business data access.");
      }
      if (stringLiteral(node) || ts.isTemplateExpression(node)) {
        const value = ts.isTemplateExpression(node)
          ? node.head.text + node.templateSpans.map((span) => span.literal.text).join("")
          : node.text;
        if (file !== "src/tenant/helpers.ts" && /^org:/.test(value)) {
          report("A2", node, "Build company-prefixed storage names with the tenant helpers.");
        }
        if (file !== "src/db/client.ts" && !admin.has(file) &&
            (/SET_CONFIG\s*\(|SET\s+(?:LOCAL\s+)?APP\.TENANT_ID/i.test(value) ||
             /(?:^|[;\n])\s*(?:BEGIN\b|START\s+TRANSACTION\b)/i.test(value))) {
          report("A1", node, "Only the database client may open runtime Neon transactions or set the tenant.");
        }
      }
      if (leafSchema && ts.isPropertyAssignment(node) && nameOf(node.name) === "inputSchema") {
        schema(node.initializer, new Set());
      }
    }
    forEachChild(node, visit);
  }

  function collect(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      locals.set(node.name.text, node.initializer);
    }
    forEachChild(node, collect);
  }

  const diagnostics = program.getSyntacticDiagnostics(absolute);
  if (diagnostics.length) {
    for (const diagnostic of diagnostics) {
      violations.add("Parser " + file + ":" + lineAt(diagnostic.pos) + " " + diagnostic.text);
    }
    return;
  }
  if (leafSchema) collect(src);
  visit(src);
}

try {
  for (const file of files) nonempty(file);
  for (const folder of trees) {
    if (tree(folder).length === 0) throw new Error(folder + " has no TypeScript sources.");
  }
  const api = new API();
  try {
    const runtimeConfig = path.resolve(root, "tsconfig.json");
    const widgetConfig = path.resolve(root, "widgets/tsconfig.json");
    const snapshot = api.updateSnapshot({ openProjects: [runtimeConfig, widgetConfig] });
    const runtime = snapshot.getProject(runtimeConfig)?.program;
    const widgets = snapshot.getProject(widgetConfig)?.program;
    if (!runtime || !widgets) throw new Error("Could not open both TypeScript projects.");
    for (const file of tree("src")) inspect(file, runtime);
    for (const file of tree("widgets")) inspect(file, widgets);
    snapshot.dispose();
  } finally {
    api.close();
  }
  if (violations.size) {
    for (const violation of violations) console.error(violation);
    process.exitCode = 1;
  } else {
    console.log("Architecture check passed (A1-A5).");
  }
} catch (error) {
  console.error("Architecture check could not complete:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
}
