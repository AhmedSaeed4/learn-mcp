import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  authorizeCompanyInventoryMember,
  authorizeManagerAction,
} from "../access/guard";
import {
  listProductsFromDb,
  listSuppliersFromDb,
  upsertProductInDb,
  upsertSupplierInDb,
} from "../db/inventory";
import {
  formatUnitQuantity,
  visiblePkrOrNull,
  visiblePkrText,
} from "../inventory/money";
import {
  confirmationInputFields,
  confirmationRequiredOutputSchema,
  requireConfirmation,
} from "../security/confirmations";
import { requireToolScope, SCOPE_ADMIN, SCOPE_READ } from "../security/scopes";
import { withTenantDb } from "../tenant/router";
import {
  enforceWriteRateLimit,
  getRuntimeEnv,
  handleTenantToolError,
  requireAdminCallerForTool,
  requireReadCallerForTool,
  toolError,
} from "./context";
import { entityCodeSchema, skuSchema } from "./schemas";

const listProductsInputSchema = z.strictObject({
  search: z.string().trim().max(80).optional(),
  categoryCode: entityCodeSchema.optional(),
  includeInactive: z.boolean().optional().default(false),
});

const productItemOutputSchema = z.object({
  productId: z.string(),
  sku: z.string(),
  name: z.string(),
  categoryCode: z.string(),
  categoryName: z.string(),
  unitCode: z.string(),
  decimalPlaces: z.number().int().min(0).max(3),
  active: z.boolean(),
  preferredSupplierCode: z.string().nullable(),
  preferredSupplierName: z.string().nullable(),
  preferredUnitPricePkr: z.number().nullable(),
});

const listProductsOutputSchema = z.object({
  organizationId: z.string(),
  priceVisibility: z.enum(["visible", "redacted_for_staff"]),
  products: z.array(productItemOutputSchema),
  summary: z.string(),
});

const upsertProductInputSchema = z.strictObject({
  sku: skuSchema.describe("Unique SKU within your company (e.g. 'FLR-20KG')."),
  name: z.string().trim().min(2).max(120),
  categoryCode: entityCodeSchema.describe("Category code (e.g. 'STAPLES')."),
  categoryName: z.string().trim().min(2).max(80),
  unitCode: entityCodeSchema.describe("Unit code (e.g. 'BAG', 'CTN', 'KG')."),
  unitLabel: z.string().trim().min(1).max(40).optional().default("Unit"),
  decimalPlaces: z
    .number()
    .int()
    .min(0)
    .max(3)
    .describe("Allowed decimal places for quantities in this unit (0-3)."),
  active: z.boolean().optional().default(true),
  ...confirmationInputFields,
});

const upsertProductOutputSchema = z.object({
  organizationId: z.string(),
  product: productItemOutputSchema,
  summary: z.string(),
});

const listSuppliersInputSchema = z.strictObject({
  search: z.string().trim().max(80).optional(),
  sku: skuSchema.optional(),
  includeInactive: z.boolean().optional().default(false),
});

const supplierProductOutputSchema = z.object({
  sku: z.string(),
  productName: z.string(),
  unitCode: z.string(),
  decimalPlaces: z.number().int().min(0).max(3),
  supplierSku: z.string().nullable(),
  agreedUnitPricePkr: z.number().nullable(),
  minOrderQty: z.number(),
  leadTimeDays: z.number().int().nullable(),
  isPreferred: z.boolean(),
  active: z.boolean(),
});

const supplierItemOutputSchema = z.object({
  supplierId: z.string(),
  code: z.string(),
  name: z.string(),
  contactName: z.string().nullable(),
  phone: z.string().nullable(),
  city: z.string().nullable(),
  leadTimeDays: z.number().int().nonnegative(),
  active: z.boolean(),
  products: z.array(supplierProductOutputSchema),
});

const listSuppliersOutputSchema = z.object({
  organizationId: z.string(),
  priceVisibility: z.enum(["visible", "redacted_for_staff"]),
  suppliers: z.array(supplierItemOutputSchema),
  summary: z.string(),
});

const upsertSupplierInputSchema = z.strictObject({
  code: entityCodeSchema.describe("Unique supplier code (e.g. 'SUP-ANM')."),
  name: z.string().trim().min(2).max(120),
  contactName: z.string().trim().max(80).optional(),
  phone: z.string().trim().max(40).optional(),
  city: z.string().trim().max(60).optional(),
  leadTimeDays: z.number().int().min(0).max(120).optional().default(2),
  active: z.boolean().optional().default(true),
  catalogItems: z
    .array(
      z.strictObject({
        sku: skuSchema,
        agreedUnitPricePkr: z.number().positive(),
        minOrderQty: z.number().positive().optional().default(1),
        leadTimeDays: z.number().int().min(0).max(120).optional(),
        supplierSku: z.string().trim().max(64).optional(),
        isPreferred: z.boolean().optional().default(false),
        active: z.boolean().optional().default(true),
      }),
    )
    .max(50)
    .optional()
    .default([]),
  ...confirmationInputFields,
});

const upsertSupplierOutputSchema = z.object({
  organizationId: z.string(),
  supplier: supplierItemOutputSchema,
  summary: z.string(),
});

export function registerCatalogTools(server: McpServer): void {
  requireToolScope(
    server.registerTool(
      "list_products",
      {
        title: "List Products",
        description:
          "Look up products in the active company by SKU, name, or category, including unit decimal precision. Purchase prices are visible to supervisors and managers only and hidden from staff.",
        inputSchema: listProductsInputSchema,
        outputSchema: listProductsOutputSchema,
        annotations: {
          title: "List Products",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input) => {
        const authResult = await requireReadCallerForTool();
        if (!authResult.ok) return authResult.response;

        const env = getRuntimeEnv();
        const member = await authorizeCompanyInventoryMember({
          env,
          caller: authResult.caller,
        });
        if (!member.ok) return toolError(member.reason);

        try {
          const rows = await withTenantDb(env, member.tenant, (tx) =>
            listProductsFromDb(tx, member.tenant.orgId, {
              search: input.search,
              categoryCode: input.categoryCode,
              includeInactive: input.includeInactive,
            }),
          );
          const role = member.effectiveRole;
          const priceVisibility =
            role === "staff" ? "redacted_for_staff" : "visible";
          const products = rows.map((p) => ({
            productId: p.productId,
            sku: p.sku,
            name: p.name,
            categoryCode: p.categoryCode,
            categoryName: p.categoryName,
            unitCode: p.unitCode,
            decimalPlaces: p.decimalPlaces,
            active: p.active,
            preferredSupplierCode: p.preferredSupplierCode,
            preferredSupplierName: p.preferredSupplierName,
            preferredUnitPricePkr: visiblePkrOrNull(role, p.preferredUnitPricePaisa),
          }));
          const lines = products.map(
            (p, idx) =>
              `${idx + 1}. ${p.sku} — ${p.name} [${p.categoryCode}, unit ${p.unitCode} (${p.decimalPlaces} dec)]${
                role === "staff"
                  ? " | purchase price: [restricted]"
                  : p.preferredUnitPricePkr !== null
                    ? ` | preferred ${p.preferredSupplierCode}: ${visiblePkrText(role, rows[idx]!.preferredUnitPricePaisa)}`
                    : " | no agreed supplier price"
              }`,
          );
          const summary =
            products.length === 0
              ? `No matching products found in "${member.tenant.orgName}".`
              : `Products in "${member.tenant.orgName}" (${products.length}):\n` +
                lines.join("\n");

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: member.tenant.orgId,
              priceVisibility,
              products,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            member.tenant,
            "list_products",
            "Could not load company products right now.",
            error,
          );
        }
      },
    ),
    SCOPE_READ,
  );

  requireToolScope(
    server.registerTool(
      "upsert_product",
      {
        title: "Create or Update Product",
        description:
          "Manager-only tool to create or update a product SKU, category, and unit decimal precision in your active company. Requires confirmation.",
        inputSchema: upsertProductInputSchema,
        outputSchema: z.union([
          upsertProductOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Create or Update Product",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input, ctx) => {
        const admin = requireAdminCallerForTool("upsert_product");
        if (!admin.ok) return admin.response;

        const env = getRuntimeEnv();
        const preCheck = await authorizeManagerAction(env, admin.caller);
        if (!preCheck.ok) return toolError(preCheck.reason);
        const caller = preCheck.tenant;

        const boundArgs = {
          callerMembershipId: caller.membershipId,
          sku: input.sku,
          name: input.name,
          categoryCode: input.categoryCode,
          categoryName: input.categoryName,
          unitCode: input.unitCode,
          unitLabel: input.unitLabel,
          decimalPlaces: input.decimalPlaces,
          active: input.active,
        };
        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "upsert_product",
          boundArgs,
          summary: `Save product ${input.sku} ("${input.name}", category ${input.categoryCode}, unit ${input.unitCode} @ ${input.decimalPlaces} decimal places) in "${caller.orgName}"?`,
          typedValue: input.sku,
          typedNoun: "the SKU exactly as shown above",
          confirmationToken: input.confirmationToken,
          confirmation: input.confirmation,
        });
        if (!gate.confirmed) return gate.response;

        const rateLimit = await enforceWriteRateLimit(caller);
        if (!rateLimit.ok) return rateLimit.response;

        const postCheck = await authorizeManagerAction(env, caller);
        if (!postCheck.ok) return toolError(postCheck.reason);
        if (postCheck.tenant.membershipId !== caller.membershipId) {
          return toolError(
            "Company membership changed after confirmation; request a fresh confirmation.",
          );
        }

        try {
          const saved = await withTenantDb(env, postCheck.tenant, (tx) =>
            upsertProductInDb(tx, {
              orgId: postCheck.tenant.orgId,
              sku: input.sku,
              name: input.name,
              categoryCode: input.categoryCode,
              categoryName: input.categoryName,
              unitCode: input.unitCode,
              unitLabel: input.unitLabel,
              decimalPlaces: input.decimalPlaces,
              active: input.active,
            }),
          );
          const product = {
            productId: saved.productId,
            sku: saved.sku,
            name: saved.name,
            categoryCode: saved.categoryCode,
            categoryName: saved.categoryName,
            unitCode: saved.unitCode,
            decimalPlaces: saved.decimalPlaces,
            active: saved.active,
            preferredSupplierCode: saved.preferredSupplierCode,
            preferredSupplierName: saved.preferredSupplierName,
            preferredUnitPricePkr: visiblePkrOrNull(
              "manager",
              saved.preferredUnitPricePaisa,
            ),
          };
          const summary = `Saved product ${product.sku} ("${product.name}", unit ${product.unitCode} / ${product.decimalPlaces} dec) in "${postCheck.tenant.orgName}".`;
          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: postCheck.tenant.orgId,
              product,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            postCheck.tenant,
            "upsert_product",
            "Could not save product right now.",
            error,
          );
        }
      },
    ),
    SCOPE_ADMIN,
  );

  requireToolScope(
    server.registerTool(
      "list_suppliers",
      {
        title: "List Suppliers",
        description:
          "Look up company suppliers and supplied SKUs. Agreed supplier purchase prices are visible to supervisors and managers only and strictly hidden from staff.",
        inputSchema: listSuppliersInputSchema,
        outputSchema: listSuppliersOutputSchema,
        annotations: {
          title: "List Suppliers",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input) => {
        const authResult = await requireReadCallerForTool();
        if (!authResult.ok) return authResult.response;

        const env = getRuntimeEnv();
        const member = await authorizeCompanyInventoryMember({
          env,
          caller: authResult.caller,
        });
        if (!member.ok) return toolError(member.reason);

        try {
          const rows = await withTenantDb(env, member.tenant, (tx) =>
            listSuppliersFromDb(tx, member.tenant.orgId, {
              search: input.search,
              sku: input.sku,
              includeInactive: input.includeInactive,
            }),
          );
          const role = member.effectiveRole;
          const priceVisibility =
            role === "staff" ? "redacted_for_staff" : "visible";

          const suppliers = rows.map((s) => ({
            supplierId: s.supplierId,
            code: s.code,
            name: s.name,
            contactName: s.contactName,
            phone: s.phone,
            city: s.city,
            leadTimeDays: s.leadTimeDays,
            active: s.active,
            products: s.products.map((p) => ({
              sku: p.sku,
              productName: p.productName,
              unitCode: p.unitCode,
              decimalPlaces: p.decimalPlaces,
              supplierSku: p.supplierSku,
              agreedUnitPricePkr: visiblePkrOrNull(
                role,
                p.agreedUnitPricePaisa,
              ),
              minOrderQty: formatUnitQuantity(
                p.minOrderQtyMillis,
                p.decimalPlaces,
              ),
              leadTimeDays: p.leadTimeDays,
              isPreferred: p.isPreferred,
              active: p.active,
            })),
          }));

          const textLines = suppliers.map((s, idx) => {
            const rawSup = rows[idx]!;
            const skuDetails = s.products
              .map((p, pIdx) => {
                const rawP = rawSup.products[pIdx]!;
                return role === "staff"
                  ? `${p.sku} (price restricted)`
                  : `${p.sku} @ ${visiblePkrText(role, rawP.agreedUnitPricePaisa)}`;
              })
              .join(", ");
            return `- ${s.code}: ${s.name} (lead ${s.leadTimeDays}d${s.city ? `, ${s.city}` : ""})${
              skuDetails ? ` -> ${skuDetails}` : ""
            }`;
          });
          const summary =
            suppliers.length === 0
              ? `No matching suppliers found in "${member.tenant.orgName}".`
              : `Suppliers in "${member.tenant.orgName}" (${suppliers.length}):\n` +
                textLines.join("\n");

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: member.tenant.orgId,
              priceVisibility,
              suppliers,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            member.tenant,
            "list_suppliers",
            "Could not load suppliers right now.",
            error,
          );
        }
      },
    ),
    SCOPE_READ,
  );

  requireToolScope(
    server.registerTool(
      "upsert_supplier",
      {
        title: "Create or Update Supplier",
        description:
          "Manager-only tool to create or update a supplier and its agreed PKR product prices. Requires confirmation.",
        inputSchema: upsertSupplierInputSchema,
        outputSchema: z.union([
          upsertSupplierOutputSchema,
          confirmationRequiredOutputSchema,
        ]),
        annotations: {
          title: "Create or Update Supplier",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (input, ctx) => {
        const admin = requireAdminCallerForTool("upsert_supplier");
        if (!admin.ok) return admin.response;

        const env = getRuntimeEnv();
        const preCheck = await authorizeManagerAction(env, admin.caller);
        if (!preCheck.ok) return toolError(preCheck.reason);
        const caller = preCheck.tenant;

        const boundArgs = {
          callerMembershipId: caller.membershipId,
          code: input.code,
          name: input.name,
          contactName: input.contactName ?? null,
          phone: input.phone ?? null,
          city: input.city ?? null,
          leadTimeDays: input.leadTimeDays,
          active: input.active,
          catalogItems: input.catalogItems,
        };
        const gate = await requireConfirmation({
          caller,
          ctx,
          tool: "upsert_supplier",
          boundArgs,
          summary: `Save supplier ${input.code} ("${input.name}") with ${input.catalogItems.length} agreed price item(s) in "${caller.orgName}"?`,
          typedValue: input.code,
          typedNoun: "the supplier code exactly as shown above",
          confirmationToken: input.confirmationToken,
          confirmation: input.confirmation,
        });
        if (!gate.confirmed) return gate.response;

        const rateLimit = await enforceWriteRateLimit(caller);
        if (!rateLimit.ok) return rateLimit.response;

        const postCheck = await authorizeManagerAction(env, caller);
        if (!postCheck.ok) return toolError(postCheck.reason);
        if (postCheck.tenant.membershipId !== caller.membershipId) {
          return toolError(
            "Company membership changed after confirmation; request a fresh confirmation.",
          );
        }

        try {
          const saved = await withTenantDb(env, postCheck.tenant, (tx) =>
            upsertSupplierInDb(tx, {
              orgId: postCheck.tenant.orgId,
              actorUserId: postCheck.tenant.userId,
              code: input.code,
              name: input.name,
              contactName: input.contactName,
              phone: input.phone,
              city: input.city,
              leadTimeDays: input.leadTimeDays,
              active: input.active,
              catalogItems: input.catalogItems,
            }),
          );
          const supplier = {
            supplierId: saved.supplierId,
            code: saved.code,
            name: saved.name,
            contactName: saved.contactName,
            phone: saved.phone,
            city: saved.city,
            leadTimeDays: saved.leadTimeDays,
            active: saved.active,
            products: saved.products.map((p) => ({
              sku: p.sku,
              productName: p.productName,
              unitCode: p.unitCode,
              decimalPlaces: p.decimalPlaces,
              supplierSku: p.supplierSku,
              agreedUnitPricePkr: visiblePkrOrNull(
                "manager",
                p.agreedUnitPricePaisa,
              ),
              minOrderQty: formatUnitQuantity(
                p.minOrderQtyMillis,
                p.decimalPlaces,
              ),
              leadTimeDays: p.leadTimeDays,
              isPreferred: p.isPreferred,
              active: p.active,
            })),
          };
          const summary = `Saved supplier ${supplier.code} ("${supplier.name}") with ${supplier.products.length} catalog item(s).`;
          return {
            content: [{ type: "text", text: summary }],
            structuredContent: {
              organizationId: postCheck.tenant.orgId,
              supplier,
              summary,
            },
          };
        } catch (error) {
          return handleTenantToolError(
            postCheck.tenant,
            "upsert_supplier",
            "Could not save supplier right now.",
            error,
          );
        }
      },
    ),
    SCOPE_ADMIN,
  );
}
