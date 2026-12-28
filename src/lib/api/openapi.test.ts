import { describe, it, expect, beforeAll } from "vitest";

let v1: typeof import("@/server/routes/v1").v1;
let openApiSpec: typeof import("./openapi").openApiSpec;

const EXPECTED_API_KEY_SCOPES = [
  "channels:read", "channels:write",
  "conversations:read", "conversations:write",
  "contacts:read", "contacts:write",
  "rules:read", "rules:write",
  "sequences:read", "sequences:write",
  "tags:read", "tags:write",
  "settings:read", "settings:write",
  "sources:read", "sources:write",
  "webhooks:read", "webhooks:write",
  "stats:read",
  "content:read", "content:write",
  "posts:read", "posts:write",
  "brands:read", "brands:write",
  "media:write",
  "instance_config:read", "instance_config:write",
  "instance_ai:read", "instance_ai:write",
] as const;

beforeAll(async () => {
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  process.env.DATABASE_URL = "postgresql://test:test@localhost:5433/test";
  ({ v1 } = await import("@/server/routes/v1"));
  ({ openApiSpec } = await import("./openapi"));
});

/** Every method+path the router registers, with Hono's `:param` rewritten to OpenAPI `{param}`. */
function registeredRoutes(): Array<{ method: string; oapiPath: string }> {
  const seen = new Set<string>();
  const out: Array<{ method: string; oapiPath: string }> = [];
  for (const r of (v1 as unknown as { routes: Array<{ method: string; path: string }> }).routes) {
    if (r.method === "ALL") continue; // mounted middleware, not an endpoint
    const oapiPath = r.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
    const key = `${r.method} ${oapiPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ method: r.method.toLowerCase(), oapiPath });
  }
  return out;
}

describe("OpenAPI spec ↔ v1 router parity", () => {
  it.each([
    ["/contacts", "get"], ["/contacts", "post"],
    ["/contacts/{contactId}", "get"], ["/contacts/{contactId}", "patch"],
    ["/conversations", "get"],
    ["/conversations/{conversationId}", "get"], ["/conversations/{conversationId}", "patch"],
    ["/conversations/{conversationId}/messages", "get"], ["/conversations/{conversationId}/messages", "post"],
    ["/messages/{messageId}", "get"], ["/comments/{commentId}", "get"],
    ["/tags", "get"], ["/tags", "post"], ["/tags/{tagId}", "patch"], ["/tags/{tagId}", "delete"],
    ["/api-keys", "post"], ["/brands", "post"], ["/sequences", "post"], ["/rules", "post"], ["/rules/{ruleId}", "patch"],
    ["/channels/{channelId}", "patch"], ["/channels/telegram/connect", "post"],
  ] as const)("documents HTTP 402 for %s %s", (path, method) => {
    const paths = openApiSpec.paths as unknown as Record<string, Record<string, { responses: Record<string, unknown> }>>;
    expect(paths[path][method].responses["402"]).toEqual({ $ref: "#/components/responses/ProRequired" });
  });

  it("documents the 24-hour grace period for webhook signing secret rotation", () => {
    expect(openApiSpec.paths["/webhooks/{webhookId}/rotate-secret"].post.description).toContain("24 hours");
  });

  it("documents when an old webhook signing secret stops signing", () => {
    expect(openApiSpec.components.schemas.WebhookEndpoint.properties).toHaveProperty("previous_secret_expires_at");
  });

  it("documents key expiry and brand field validation", () => {
    expect(openApiSpec.paths["/api-keys"].post.responses["422"].description).toMatch(/expiry/);
    expect(openApiSpec.paths["/brands"].post.responses).toHaveProperty("422");
  });

  it("documents every registered v1 route", () => {
    const paths = openApiSpec.paths as Record<string, Record<string, unknown>>;
    const missing = registeredRoutes()
      .filter(({ method, oapiPath }) => !paths[oapiPath]?.[method])
      .map(({ method, oapiPath }) => `${method.toUpperCase()} ${oapiPath}`);
    expect(missing).toEqual([]);
  });

  it("documents /health at its real path (/api/health) and raw shape", () => {
    const health = (openApiSpec.paths as unknown as Record<string, { servers?: Array<{ url: string }>; get?: { responses: Record<string, { content: Record<string, { schema: { properties: Record<string, unknown> } }> }> } }>)["/health"];
    expect(health?.get).toBeTruthy();
    // Health lives at /api/health, NOT /api/v1/health — override the server for this path.
    expect(health!.servers?.[0]?.url).toBe("/api");
    const schema = health!.get!.responses["200"].content["application/json"].schema;
    expect(schema.properties).toHaveProperty("status");
    expect(schema.properties).toHaveProperty("timestamp");
    // The handler returns a raw object, not the { data, error } envelope.
    expect(schema.properties).not.toHaveProperty("data");
  });

  it("lists the accepted post platforms on create and update", () => {
    const posts = (openApiSpec.paths as unknown as Record<string, Record<string, { requestBody: { content: { "application/json": { schema: { properties: { platform: { enum: string[] } } } } } } }>>);
    const platform = (path: string, method: string) => posts[path][method].requestBody.content["application/json"].schema.properties.platform;
    const expected = ["instagram", "facebook", "tiktok", "youtube", "threads", "x", "linkedin", "discord", "telegram"];
    expect(platform("/posts", "post").enum).toEqual(expected);
    expect(platform("/posts/{postId}", "patch").enum).toEqual(expected);
  });

  it("Channel schema documents platform_id (A14 — handler returns it)", () => {
    const channel = (openApiSpec.components.schemas as unknown as Record<string, { properties: Record<string, unknown> }>).Channel;
    expect(channel.properties).toHaveProperty("platform_id");
  });

  it("Message.status enum includes held and expired", () => {
    const msg = (openApiSpec.components.schemas as unknown as Record<string, { properties: { status: { enum: string[] } } }>).Message;
    expect(msg.properties.status.enum).toEqual(expect.arrayContaining(["held", "expired"]));
  });

  // the AutoReplyRule schema is the create/patch REQUEST contract (and the read response).
  // It must mirror the writable zod enum on create/patch. SEQTRIGGER1 shipped trigger-driven
  // enrollment, so `sequence` is now a writable response_type (it requires response_config.sequence_id)
  // and the spec advertises it alongside the others.
  it("AutoReplyRule.response_type enum mirrors the writable zod enum (incl. `sequence`)", () => {
    const rule = (openApiSpec.components.schemas as unknown as Record<string, { properties: { response_type: { enum: string[] } } }>).AutoReplyRule;
    expect(rule.properties.response_type.enum).toEqual(
      expect.arrayContaining(["text", "random_text", "none", "ai_rephrase", "follow_gate", "sequence"]),
    );
  });

  it("documents the exact API-key scope catalog on read and create schemas", () => {
    const apiKey = (openApiSpec.components.schemas as unknown as Record<string, {
      properties: { scopes: { items: { enum?: readonly string[] } } };
    }>).ApiKey;
    const paths = openApiSpec.paths as unknown as Record<string, {
      post?: { requestBody?: { content: { "application/json": { schema: {
        required: string[];
        properties: { scopes: { minItems?: number; uniqueItems?: boolean; items: { enum?: readonly string[] } } };
      } } } } };
    }>;
    const createSchema = paths["/api-keys"].post?.requestBody?.content["application/json"].schema;
    const createScopes = createSchema?.properties.scopes;

    expect(apiKey.properties.scopes.items.enum).toEqual(EXPECTED_API_KEY_SCOPES);
    expect(createScopes?.items.enum).toEqual(EXPECTED_API_KEY_SCOPES);
    expect(createSchema?.required).toEqual(expect.arrayContaining(["name", "scopes"]));
    expect(createScopes).toMatchObject({ minItems: 1, uniqueItems: true });
  });

  it("documents API-key administration as a dashboard-session operation", () => {
    const schemes = openApiSpec.components.securitySchemes as unknown as Record<string, {
      type: string;
      in?: string;
      name?: string;
    }>;
    expect(schemes.SessionCookie).toMatchObject({
      type: "apiKey",
      in: "cookie",
      name: "session",
    });

    const paths = openApiSpec.paths as unknown as Record<string, Record<string, {
      security?: Array<Record<string, never[]>>;
      responses: Record<string, unknown>;
    }>>;
    for (const [path, method] of [
      ["/api-keys", "get"],
      ["/api-keys", "post"],
      ["/api-keys/{keyId}", "delete"],
    ] as const) {
      expect(paths[path][method].security).toEqual([{ SessionCookie: [] }]);
      expect(paths[path][method].responses).toHaveProperty("403");
    }
  });

  it.each([
    ["GET", "/content", "content:read"],
    ["POST", "/content", "content:write"],
    ["GET", "/content/{contentId}", "content:read"],
    ["PATCH", "/content/{contentId}", "content:write"],
    ["DELETE", "/content/{contentId}", "content:write"],
    ["GET", "/posts", "posts:read"],
    ["POST", "/posts", "posts:write"],
    ["GET", "/posts/{postId}", "posts:read"],
    ["PATCH", "/posts/{postId}", "posts:write"],
    ["DELETE", "/posts/{postId}", "posts:write"],
    ["POST", "/posts/{postId}/publish", "posts:write"],
    ["POST", "/deliveries/{deliveryId}/reschedule", "posts:write"],
    ["POST", "/deliveries/{deliveryId}/cancel", "posts:write"],
    ["POST", "/deliveries/{deliveryId}/publish-now", "posts:write"],
    ["GET", "/brands", "brands:read"],
    ["POST", "/brands", "brands:write"],
    ["GET", "/brands/{brandKey}/channels", "brands:read"],
    ["PATCH", "/brands/{brandKey}", "brands:write"],
    ["DELETE", "/brands/{brandKey}", "brands:write"],
    ["POST", "/media", "media:write"],
    ["GET", "/channels", "channels:read"],
    ["POST", "/channels/telegram/connect", "channels:write"],
    ["GET", "/contacts", "contacts:read"],
    ["POST", "/contacts", "contacts:write"],
    ["GET", "/conversations", "conversations:read"],
    ["GET", "/rules", "rules:read"],
    ["POST", "/rules", "rules:write"],
    ["GET", "/approvals", "conversations:read"],
    ["POST", "/approvals/{approvalId}/approve", "conversations:write"],
    ["POST", "/approvals/{approvalId}/reject", "conversations:write"],
    ["POST", "/channels/connect-token", "channels:write"],
    ["GET", "/sources", "sources:read"],
    ["POST", "/sources", "sources:write"],
    ["DELETE", "/sources/{sourceId}", "sources:write"],
    ["POST", "/sources/{sourceId}/sync", "sources:write"],
    ["GET", "/channels/{channelId}", "channels:read"],
    ["PATCH", "/channels/{channelId}", "channels:write"],
    ["DELETE", "/channels/{channelId}", "channels:write"],
    ["POST", "/channels/{channelId}/drain", "channels:write"],
    ["POST", "/channels/{channelId}/gmail-filter", "channels:write"],
    ["GET", "/channels/{channelId}/posts", "channels:read"],
    ["GET", "/contacts/{contactId}", "contacts:read"],
    ["PATCH", "/contacts/{contactId}", "contacts:write"],
    ["DELETE", "/contacts/{contactId}", "contacts:write"],
    ["GET", "/conversations/{conversationId}", "conversations:read"],
    ["PATCH", "/conversations/{conversationId}", "conversations:write"],
    ["GET", "/messages/{messageId}", "conversations:read"],
    ["GET", "/comments/{commentId}", "conversations:read"],
    ["GET", "/conversations/{conversationId}/messages", "conversations:read"],
    ["POST", "/conversations/{conversationId}/messages", "conversations:write"],
    ["GET", "/rules/{ruleId}", "rules:read"],
    ["PATCH", "/rules/{ruleId}", "rules:write"],
    ["DELETE", "/rules/{ruleId}", "rules:write"],
    ["GET", "/sequences", "sequences:read"],
    ["POST", "/sequences", "sequences:write"],
    ["GET", "/sequences/{sequenceId}", "sequences:read"],
    ["PATCH", "/sequences/{sequenceId}", "sequences:write"],
    ["DELETE", "/sequences/{sequenceId}", "sequences:write"],
    ["POST", "/sequences/{sequenceId}/enroll", "sequences:write"],
    ["DELETE", "/sequences/{sequenceId}/enrollments/{enrollmentId}", "sequences:write"],
    ["GET", "/stats/response-times", "stats:read"],
    ["GET", "/audit-log", "settings:read"],
    ["POST", "/messages/prune", "settings:write"],
    ["POST", "/webhook-events/prune", "settings:write"],
    ["GET", "/workspace", "settings:read"],
    ["PATCH", "/workspace", "settings:write"],
    ["GET", "/license", "settings:read"],
    ["POST", "/license", "settings:write"],
    ["DELETE", "/license", "settings:write"],
    ["GET", "/settings/ai/providers", "instance_ai:read"],
    ["POST", "/settings/ai/providers", "instance_ai:write"],
    ["PUT", "/settings/ai/providers", "instance_ai:write"],
    ["PATCH", "/settings/ai/providers/{id}", "instance_ai:write"],
    ["DELETE", "/settings/ai/providers/{id}", "instance_ai:write"],
    ["PUT", "/settings/ai/providers/reorder", "instance_ai:write"],
    ["POST", "/settings/ai/providers/models", "instance_ai:write"],
    ["POST", "/settings/ai/providers/test", "instance_ai:write"],
    ["POST", "/settings/ai/providers/{id}/test", "instance_ai:write"],
    ["GET", "/settings/publishing-oauth", "instance_config:read"],
    ["PUT", "/settings/publishing-oauth", "instance_config:write"],
    ["GET", "/settings/ai", "instance_ai:read"],
    ["PUT", "/settings/ai", "instance_ai:write"],
    ["DELETE", "/settings/ai", "instance_ai:write"],
    ["POST", "/settings/ai/models", "instance_ai:read"],
    ["POST", "/settings/ai/test", "instance_ai:write"],
    ["GET", "/tags", "tags:read"],
    ["POST", "/tags", "tags:write"],
    ["PATCH", "/tags/{tagId}", "tags:write"],
    ["DELETE", "/tags/{tagId}", "tags:write"],
    ["GET", "/webhooks", "webhooks:read"],
    ["POST", "/webhooks", "webhooks:write"],
    ["GET", "/webhooks/{webhookId}", "webhooks:read"],
    ["PATCH", "/webhooks/{webhookId}", "webhooks:write"],
    ["DELETE", "/webhooks/{webhookId}", "webhooks:write"],
    ["POST", "/webhooks/{webhookId}/rotate-secret", "webhooks:write"],
  ] as const)("documents %s %s as requiring %s", (method, path, requiredScope) => {
    const paths = openApiSpec.paths as unknown as Record<string, Record<string, { "x-required-scope"?: string }>>;
    expect(paths[path][method.toLowerCase()]["x-required-scope"]).toBe(requiredScope);
  });

  it("documents the additional permission needed to embed posts in content detail", () => {
    const paths = openApiSpec.paths as unknown as Record<string, Record<string, { description?: string }>>;
    expect(paths["/content/{contentId}"].get.description).toContain("posts:read");
  });
});

describe("list pagination contracts", () => {
  it.each([
    ["/contacts", 30, "meta"],
    ["/conversations", 30, "meta"],
    ["/conversations/{conversationId}/messages", 50, "meta"],
    ["/content", 20, "data"],
    ["/posts", 20, "data"],
  ])("documents %s cursor, limits and response location", (path, defaultLimit, location) => {
    const operation = (openApiSpec.paths as unknown as Record<string, { get: {
      parameters: Array<{ name: string; schema: Record<string, unknown> }>;
      responses: Record<string, { content: Record<string, { schema: { properties: Record<string, unknown> } }> }>;
    } }>)[path].get;
    expect(operation.parameters?.map((p) => p.name)).toContain("cursor");
    expect(operation.parameters.map((p) => p.name)).not.toContain("page");
    expect(operation.parameters.find((p) => p.name === "limit")?.schema).toMatchObject({ default: defaultLimit, minimum: 1, maximum: 100 });
    const container = operation.responses["200"].content["application/json"].schema.properties[location];
    if (location === "meta") expect(container).toEqual({ $ref: "#/components/schemas/Pagination" });
    else expect(container).toMatchObject({ properties: { nextCursor: { type: ["string", "null"] } } });
  });
});

describe("outbound webhook consumer documentation", () => {
  it("describes every subscribable event and its data fields", async () => {
    const { EVENT_TYPES } = await import("@/lib/events");
    const description = [
      openApiSpec.tags.find((tag) => tag.name === "Webhooks")!.description,
      openApiSpec.paths["/webhooks"].post.description,
    ].join("\n");
    for (const type of [...EVENT_TYPES, "post.first_comment"]) expect(description).toContain(type);
    expect(description).toContain("`X-PostStack-Signature: t=<unix>,v1=<hmac>`");
    for (const field of ["workspaceId", "channelId", "publishedAt", "firstComment", "platformSenderId", "X-PostStack-Signature", "timestamp.raw-body", "8 attempts"]) expect(description).toContain(field);
  });
});

it("documents insufficient_scope for every scoped operation", () => {
  for (const methods of Object.values(openApiSpec.paths)) {
    for (const operation of Object.values(methods)) {
      const op = operation as { "x-required-scope"?: string; responses?: Record<string, unknown> };
      if (op["x-required-scope"]) expect(op.responses?.["403"]).toEqual({ $ref: "#/components/responses/InsufficientScope" });
    }
  }
  expect(openApiSpec.components.responses).toHaveProperty("InsufficientScope");
});

describe("account insights contract", () => {
  type Operation = { "x-required-scope"?: string; parameters?: Array<{ name: string; in: string; required?: boolean }>; requestBody?: unknown; responses: Record<string, { headers?: Record<string, unknown>; content?: Record<string, { examples?: Record<string, unknown> }> }> };
  const op = (path: string, method: string) => (openApiSpec.paths as unknown as Record<string, Record<string, Operation>>)[path]?.[method];

  it.each([
    ["get", "/channels/{channelId}/insights", "stats:read", ["200", "401", "402", "403", "404", "422"]],
    ["patch", "/channels/{channelId}/insights", "channels:write", ["200", "401", "402", "403", "404", "422"]],
    ["get", "/channels/{channelId}/insights/account", "stats:read", ["200", "400", "401", "402", "403", "404", "422"]],
    ["get", "/channels/{channelId}/insights/posts", "stats:read", ["200", "400", "401", "402", "403", "404", "422"]],
    ["post", "/channels/{channelId}/insights/refresh", "channels:write", ["202", "401", "402", "403", "404", "422", "429"]],
  ] as const)("documents %s %s with its scope and responses", (method, path, scope, codes) => {
    const operation = op(path, method);
    expect(operation?.["x-required-scope"]).toBe(scope);
    expect(Object.keys(operation?.responses ?? {})).toEqual(expect.arrayContaining([...codes]));
  });

  it("documents the account range, metrics, decimal strings and refresh limit", () => {
    const account = op("/channels/{channelId}/insights/account", "get")!;
    expect(account.parameters?.filter((p) => p.in === "query").map((p) => [p.name, !!p.required])).toEqual([["from", true], ["to", true], ["metrics", false]]);
    expect(Object.keys(account.responses["200"].content!["application/json"].examples ?? {})).toEqual(expect.arrayContaining(["empty", "permission", "rangeUnavailable", "rangeAvailable"]));
    const decimal = (openApiSpec.components.schemas as unknown as Record<string, { type: unknown; pattern?: string }>).InsightDecimal;
    expect(decimal).toMatchObject({ type: ["string", "null"] });
    expect(new RegExp(decimal.pattern!).test("9007199254740993")).toBe(true);
    expect(new RegExp(decimal.pattern!).test("1e3")).toBe(false);
    expect(op("/channels/{channelId}/insights/refresh", "post")!.responses["429"].headers).toHaveProperty("Retry-After");
    expect(op("/channels/{channelId}/insights", "patch")!.requestBody).toMatchObject({ content: { "application/json": { schema: { additionalProperties: false, required: ["collectionMode"] } } } });
    const paths = Object.keys(openApiSpec.paths).filter((path) => path.includes("/insights"));
    expect(paths.sort()).toEqual(["/channels/{channelId}/insights", "/channels/{channelId}/insights/account", "/channels/{channelId}/insights/posts", "/channels/{channelId}/insights/refresh"]);
  });

  it("lists insights among channel capabilities", () => {
    const channel = (openApiSpec.components.schemas as unknown as Record<string, { properties: { capabilities: { items: { enum: string[] } } } }>).Channel;
    expect(channel.properties.capabilities.items.enum).toContain("insights");
  });

  it("explains the provider calendar day on each observation", () => {
    const observation = (openApiSpec.components.schemas as unknown as Record<string, { properties: Record<string, { description?: string }> }>).InsightObservation;
    expect(observation.properties.providerDay.description).toContain("America/Los_Angeles");
    expect(observation.properties.providerDay.description).toContain("Instagram app");
  });
});

it("documents what deleting content does to scheduled posts and deliveries", () => {
  const operation = openApiSpec.paths["/content/{contentId}"].delete;
  expect(operation.description).toMatch(/scheduled deliveries remain scheduled/i);
  expect(operation.description).toContain("POST /deliveries/{deliveryId}/cancel");
});

describe("strict request bodies", () => {
  it.each([
    ["/posts", "post", "postCreateBody"], ["/posts/{postId}", "patch", "postPatchBody"],
    ["/content", "post", "contentCreateBody"], ["/content/{contentId}", "patch", "contentPatchBody"],
    ["/sequences", "post", "sequenceCreateBody"], ["/sequences/{sequenceId}", "patch", "sequencePatchBody"],
    ["/sequences/{sequenceId}/enroll", "post", "sequenceEnrollBody"],
  ] as const)("%s %s documents exactly the accepted fields and no others", async (path, method, name) => {
    const schema = { ...(await import("@/lib/content/schemas")), ...(await import("@/lib/sequences/schema")) }[name];
    type Operation = { description?: string; requestBody: { content: { "application/json": { schema: { additionalProperties?: boolean; properties: object } } } } };
    const operation = (openApiSpec.paths as unknown as Record<string, Record<string, Operation>>)[path]![method]!;
    const body = operation.requestBody.content["application/json"].schema;
    expect(body.additionalProperties).toBe(false);
    expect(Object.keys(body.properties).sort()).toEqual(Object.keys(schema.shape).sort());
    expect(operation.description).toContain("unknown fields are refused with 422");
  });
});

it("documents that contact import refuses unknown fields", () => {
  expect(openApiSpec.components.schemas.ContactImport).toMatchObject({ additionalProperties: false });
  expect(openApiSpec.paths["/contacts"].post.description).toContain("unknown fields are refused with 422");
});
