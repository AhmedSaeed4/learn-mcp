
import fs from "node:fs";
import path from "node:path";
import * as ts from "typescript/unstable/ast";
import { skipTrivia } from "typescript/unstable/ast/scanner";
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
      if (member === "getByName" || member === "idFromName") {
        if (file !== "src/durable-objects/user-state.ts") {
          report("A2", node, "Resolve Durable Object names through the owning stub helper.");
        }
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
