import { and, asc, count, eq, isNull, notInArray } from "drizzle-orm";
import { db, isUniqueViolation } from "@/lib/db";
import { brands, channels, content, type AiDisclosureLevel } from "@/db/schema";
import { ApiError } from "@/lib/api/response";
import { STORY_TEMPLATES } from "@/lib/stories";
import { BRAND_ACCENT_RE, BRAND_KEY_RE, brandName } from "./validation";
import { createWithinLimit } from "@/lib/license/limit-guard";

export type BrandRow = typeof brands.$inferSelect;

/** A brand's auto-Story template id must be a known (built-in or registered) template. null/"" clears
 *  it (→ the renderer's default). Validated against the live registry so PRO custom templates pass too. */
function validateStoryTemplate(id: string | null | undefined): string | null {
  if (id === undefined || id === null || id === "") return null;
  if (!STORY_TEMPLATES[id]) throw new ApiError("invalid_request", `Unknown story template '${id}'`, 422);
  return id;
}


function validateAccent(accent: string | null | undefined): string | null {
  if (!accent) return null;
  if (!BRAND_ACCENT_RE.test(accent)) throw new ApiError("invalid_request", "Accent colour must be a hex colour like #7aa2f7", 422);
  return accent;
}

/** A DB executor: the pool client or a transaction handle. */
export type DbExec = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface BrandInput {
  key: string;
  name: string;
  accent?: string | null;
  icon?: string | null;
  story_template?: string | null;
  default_ai_disclosure?: AiDisclosureLevel | null;
  default_ai_disclosure_note?: string | null;
}

/** Validate a new brand's fields (422 with the field's message) and return the values to store. */
function brandValues(input: BrandInput) {
  const key = input.key.trim();
  if (!key) throw new ApiError("invalid_request", "Brand key is required", 422);
  if (key.length > 64) throw new ApiError("invalid_request", "Brand key must be at most 64 characters", 422);
  if (!BRAND_KEY_RE.test(key)) {
    throw new ApiError("invalid_request", "Brand key may contain only letters, digits, dots, dashes and underscores", 422);
  }
  const name = brandName.safeParse(input.name);
  if (!name.success) throw new ApiError("invalid_request", name.error.issues[0]!.message, 422);
  return {
    key,
    name: name.data,
    accent: validateAccent(input.accent),
    icon: input.icon ?? null,
    story_template: validateStoryTemplate(input.story_template),
    // AIDISC2: the brand's default AI declaration. Undefined stays NULL = this brand sets no default.
    default_ai_disclosure: input.default_ai_disclosure ?? null,
    default_ai_disclosure_note: input.default_ai_disclosure_note ?? null,
  };
}

export async function createBrand(input: BrandInput, workspaceId: string, exec: DbExec = db): Promise<BrandRow> {
  const values = brandValues(input);
  const inserted = await exec
    .insert(brands)
    .values({ workspace_id: workspaceId, ...values })
    .returning()
    .catch((err: unknown) => {
      if (isUniqueViolation(err)) throw new ApiError("conflict", "This brand already exists", 409);
      throw err;
    });
  return inserted[0]!;
}

export function createBrandWithinLimit(input: BrandInput, workspaceId: string) {
  // Field errors first: a customer fixes the form before learning about the plan limit.
  brandValues(input);
  const scope = eq(brands.workspace_id, workspaceId);
  return createWithinLimit("brands", {
    exempt: async tx => !!(await tx.query.brands.findFirst({
      where: and(scope, eq(brands.key, input.key.trim())),
      columns: { key: true },
    })),
    count: async tx => (await tx.select({ total: count() }).from(brands).where(scope))[0]!.total,
    create: tx => createBrand(input, workspaceId, tx),
  });
}

export async function listBrands(workspaceId: string): Promise<BrandRow[]> {
  return db.query.brands.findMany({ where: eq(brands.workspace_id, workspaceId), orderBy: [asc(brands.name)] });
}

export async function getBrand(workspaceId: string, key: string): Promise<BrandRow | undefined> {
  return db.query.brands.findFirst({ where: and(eq(brands.workspace_id, workspaceId), eq(brands.key, key)) });
}

/** Content may name only a brand of its own workspace (blank = no brand). */
export async function assertKnownBrand(workspaceId: string, key: string | undefined): Promise<void> {
  if (!key || await getBrand(workspaceId, key)) return;
  const message = `Unknown brand '${key}'. Create the brand first or leave the field empty.`;
  throw new ApiError("validation_error", message, 422, [{ path: "profile", message }]);
}

export async function updateBrand(
  workspaceId: string,
  key: string,
  patch: {
    name?: string;
    accent?: string | null;
    icon?: string | null;
    story_template?: string | null;
    default_ai_disclosure?: AiDisclosureLevel | null;
    default_ai_disclosure_note?: string | null;
  },
): Promise<BrandRow> {
  const set: Partial<typeof brands.$inferInsert> = { updated_at: new Date() };
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.accent !== undefined) set.accent = validateAccent(patch.accent);
  if (patch.icon !== undefined) set.icon = patch.icon;
  if (patch.story_template !== undefined) set.story_template = validateStoryTemplate(patch.story_template);
  // Explicit null clears the default back to "this brand declares nothing", so a brand-wide declaration
  // can be switched off without deleting the brand.
  if (patch.default_ai_disclosure !== undefined) set.default_ai_disclosure = patch.default_ai_disclosure;
  if (patch.default_ai_disclosure_note !== undefined) set.default_ai_disclosure_note = patch.default_ai_disclosure_note;
  const [row] = await db
    .update(brands)
    .set(set)
    .where(and(eq(brands.workspace_id, workspaceId), eq(brands.key, key)))
    .returning();
  if (!row) throw new ApiError("not_found", "Brand not found", 404);
  return row;
}

export async function deleteBrand(workspaceId: string, key: string): Promise<void> {
  // The composite brand FK is NOT ON DELETE SET NULL (that would null workspace_id too). Unassign
  // the brand's channels first (brand_key → NULL), then delete the brand — atomically.
  const deleted = await db.transaction(async (tx) => {
    const inUse = await tx.select({ title: content.title }).from(content)
      .where(and(eq(content.workspace_id, workspaceId), eq(content.profile, key), notInArray(content.status, ["published", "archived"])))
      .orderBy(asc(content.created_at)).limit(4);
    if (inUse.length) {
      const names = inUse.slice(0, 3).map((row) => `"${row.title}"`).join(", ") + (inUse.length > 3 ? " and more" : "");
      throw new ApiError("conflict", `This brand is used by unpublished content: ${names}. Move that content to another brand, archive or delete it first.`, 409);
    }
    await tx
      .update(channels)
      .set({ brand_key: null, updated_at: new Date() })
      .where(and(eq(channels.workspace_id, workspaceId), eq(channels.brand_key, key)));
    return tx
      .delete(brands)
      .where(and(eq(brands.workspace_id, workspaceId), eq(brands.key, key)))
      .returning({ key: brands.key });
  });
  if (deleted.length === 0) throw new ApiError("not_found", "Brand not found", 404);
}

/** Assign a channel to a brand (or clear with null), scoped to the workspace. The composite FK
 *  already guarantees a channel can only join a brand in its own workspace; we validate for a
 *  friendly error. */
export async function assignChannelBrand(workspaceId: string, channelId: string, brandKey: string | null): Promise<void> {
  if (brandKey !== null) {
    const brand = await getBrand(workspaceId, brandKey);
    if (!brand) throw new ApiError("invalid_request", `Unknown brand '${brandKey}'`, 400);
  }
  const res = await db
    .update(channels)
    .set({ brand_key: brandKey, updated_at: new Date() })
    .where(and(eq(channels.id, channelId), eq(channels.workspace_id, workspaceId), isNull(channels.deleted_at)))
    .returning({ id: channels.id });
  if (res.length === 0) throw new ApiError("not_found", "Channel not found", 404);
}
