import { describe, expect, it } from "vitest";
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

  it("requires a caption to publish, not to save a draft", () => {
    expect(issues(["telegram"], " ")).toEqual(["Add a caption"]);
    expect(issues(["telegram"], " ", "draft")).toEqual([]);
  });

  it("refuses media on a text post", () => {
    const result = composeSchema.safeParse({ brand: "b", title: "t", contentType: "text", mediaUrl: "https://cdn.example/a.jpg", posts: [] });
    expect(result.error?.issues.map((i) => i.message)).toEqual(["Remove the media or change the content type"]);
  });
});
