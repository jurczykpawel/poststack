import { describe, expect, it } from "vitest";
import { z } from "zod";
import "./messages";

const messages = (schema: z.ZodType, input: unknown) =>
  (schema.safeParse(input).error?.issues ?? []).map((issue) => `${issue.path.join(".")}: ${issue.message}`);

describe("human zod messages", () => {
  it("names the field instead of zod's raw size text", () => {
    const schema = z.object({ token: z.string().min(20), name: z.string().max(100), title: z.string().trim().min(1) });
    expect(messages(schema, { token: "short", name: "x".repeat(101), title: " " })).toEqual([
      "token: Token must be at least 20 characters",
      "name: Name must be at most 100 characters",
      "title: Title is required",
    ]);
  });

  it("covers missing fields, numbers, lists, formats, options and discriminators", () => {
    const schema = z.object({
      first_name: z.string(),
      priority: z.number().int().max(999),
      keywords: z.array(z.string()).min(1),
      email: z.string().email(),
      mediaUrl: z.string().url(),
      kind: z.enum(["video", "image"]),
      target: z.discriminatedUnion("platform", [z.object({ platform: z.literal("facebook") }), z.object({ platform: z.literal("tiktok") })]),
      nested: z.object({ text: z.string().max(2000) }),
    });
    expect(messages(schema, {
      priority: 1000, keywords: [], email: "x", mediaUrl: "nope", kind: "audio", target: { platform: "x" }, nested: { text: "a".repeat(2001) },
    })).toEqual([
      "first_name: First name is required",
      "priority: Priority must be at most 999",
      "keywords: Keywords must have at least 1 item",
      "email: Email must be a valid email address",
      "mediaUrl: Media URL must be a valid URL",
      "kind: Kind must be one of: video, image",
      "target.platform: Platform must be one of: facebook, tiktok",
      "nested.text: Reply text must be at most 2000 characters",
    ]);
  });

  it("keeps a message written in the schema", () => {
    expect(messages(z.object({ name: z.string().min(1, "Name is required") }), { name: "" })).toEqual(["name: Name is required"]);
  });
});
