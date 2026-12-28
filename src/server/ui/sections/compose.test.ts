import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// The import chain reaches db.ts and env.ts, which need these at load time.
vi.hoisted(() => {
  process.env.DATABASE_URL ||= "postgres://x:y@localhost:5432/z";
  process.env.JWT_SECRET ||= "test-secret-at-least-32-characters-long";
  process.env.ENCRYPTION_KEY ||= "0".repeat(64);
  process.env.APP_URL ||= "http://localhost:3000";
  process.env.CRON_SECRET ||= "test-cron-secret-at-least-32-characters-long";
});
import { composeSchema } from "./compose";
const issues = (platforms: string[], baseDescription = "Hello", mode = "now") => composeSchema.safeParse({
  brand: "b", title: "t", contentType: "text", mediaUrl: "", baseDescription,
  posts: platforms.map((platform) => ({ platform })), publish: { mode },
}).error?.issues.map((i) => i.message) ?? [];

describe("Compose text-only posts", () => {
  it("accepts platforms that publish plain text, without media", () => {
    expect(issues(["telegram", "linkedin", "x", "threads"])).toEqual([]);
  });

  it("names every channel that cannot publish plain text, also for drafts", () => {
    const message = "Turn off Instagram, YouTube: text-only posts are not supported there";
    expect(issues(["telegram", "instagram", "youtube"])).toEqual([message]);
    expect(issues(["instagram", "youtube"], "", "draft")).toEqual([message]);
  });

  it("accepts a Facebook text post", () => {
    expect(issues(["facebook"])).toEqual([]);
  });

  it("requires a caption to publish, not to save a draft", () => {
    expect(issues(["telegram"], " ")).toEqual(["Add a caption"]);
    expect(issues(["telegram"], " ", "draft")).toEqual([]);
  });

  it("refuses media on a text post", () => {
    const result = composeSchema.safeParse({ brand: "b", title: "t", contentType: "text", mediaUrl: "https://cdn.example/a.jpg", posts: [] });
    expect(result.error?.issues.map((i) => i.message)).toEqual(["Remove the media or change the content type"]);
  });
});

it("wraps unbroken words in the shared channel preview", () => {
  const css = readFileSync(new URL("../static/admin.css", import.meta.url), "utf8");
  const caption = css.match(/\.pv-cap\s*\{([^}]+)\}/)?.[1];
  expect(caption).toMatch(/overflow-wrap:\s*anywhere/);
});

describe("compose PDF document", () => {
  const issues = (platforms: string[], extra: object = {}) => composeSchema.safeParse({
    brand: "b", title: "t", contentType: "document", mediaUrl: "https://cdn.example/a.pdf",
    posts: platforms.map((platform) => ({ platform })), ...extra,
  }).error?.issues.map((i) => i.message) ?? [];

  it("takes one PDF for LinkedIn", () => {
    expect(issues(["linkedin"])).toEqual([]);
  });

  it("refuses other platforms and several files", () => {
    expect(issues(["linkedin", "facebook"])).toEqual(["A PDF works only on LinkedIn. Turn off Facebook."]);
    expect(issues(["linkedin"], { mediaUrls: ["https://cdn.example/a.pdf", "https://cdn.example/b.pdf"] })).toEqual(["A document post takes exactly one PDF."]);
  });
});
