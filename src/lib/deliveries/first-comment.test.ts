import { beforeEach, describe, expect, it, vi } from "vitest";
import { firstCommenter, firstCommentEligibility, firstCommentTooLong } from "./first-comment";
import { hasFeature } from "@/lib/license/gate";

vi.mock("@/lib/env", () => ({ env: {} }));
vi.mock("@/lib/license/gate", () => ({ hasFeature: vi.fn() }));
const channel = { platform: "instagram" as const, default_first_comment: " default " };
beforeEach(() => { vi.clearAllMocks(); vi.mocked(hasFeature).mockResolvedValue(true); });

describe("firstCommentEligibility", () => {
  it("inherits and trims the channel default", async () => {
    expect(await firstCommentEligibility(channel, {})).toEqual({ text: "default" });
  });
  it("honours an empty override before the license check", async () => {
    expect(await firstCommentEligibility(channel, { firstComment: " " })).toEqual({ text: "", reason: "no_text" });
    expect(hasFeature).not.toHaveBeenCalled();
  });
  it("checks licensing before platform support", async () => {
    vi.mocked(hasFeature).mockResolvedValue(false);
    expect(await firstCommentEligibility({ ...channel, platform: "linkedin" }, {})).toEqual({
      text: "default", reason: "unlicensed",
    });
  });
  it.each(["linkedin", "telegram"] as const)("recognises unsupported %s", async (platform) => {
    expect(await firstCommentEligibility({ ...channel, platform }, {})).toEqual({
      text: "default", reason: "unsupported_platform",
    });
  });
  // PROVFIX1: YouTube refuses comments on a private video (recorded 403, __fixtures__/recorded/youtube-upload-private.json)
  // and the provider uploads as private unless told otherwise — the comment could only fail and alert.
  it.each([[undefined], ["private"]])("skips a YouTube video published as private (privacyStatus=%s)", async (privacyStatus) => {
    expect(await firstCommentEligibility({ ...channel, platform: "youtube" }, { options: privacyStatus ? { privacyStatus } : {} })).toEqual({
      text: "default", reason: "private_post",
    });
  });
  it.each(["unlisted", "public"])("comments on a YouTube video published as %s (recorded: accepted on unlisted)", async (privacyStatus) => {
    expect(await firstCommentEligibility({ ...channel, platform: "youtube" }, { options: { privacyStatus } })).toEqual({ text: "default" });
  });
  it("comments on X, and an empty override still suppresses the default there", async () => {
    const x = { ...channel, platform: "twitter" as const };
    expect(await firstCommentEligibility(x, {})).toEqual({ text: "default" });
    expect(await firstCommentEligibility(x, { firstComment: "" })).toEqual({ text: "", reason: "no_text" });
    vi.mocked(hasFeature).mockResolvedValue(false);
    expect(await firstCommentEligibility(x, {})).toEqual({ text: "default", reason: "unlicensed" });
  });
  it.each(["facebook", "instagram", "youtube", "twitter", "threads"] as const)("has a way to comment on %s", (platform) => {
    expect(firstCommenter(platform)).toBeDefined();
  });
  it.each(["linkedin", "telegram", "gmail", "tiktok", "discord"] as const)("has none on %s", (platform) => {
    expect(firstCommenter(platform)).toBeUndefined();
  });
  it("says how much to shorten an X comment, and only there", () => {
    expect(firstCommentTooLong("twitter", "a".repeat(280))).toBeUndefined();
    expect(firstCommentTooLong("twitter", "a".repeat(283))).toBe("First comment is too long for X (Twitter): shorten it by 3 characters (limit 280).");
    expect(firstCommentTooLong("instagram", "a".repeat(5000))).toBeUndefined();
  });
  it("counts a link and emoji the way the platform does", () => {
    const link = `https://example.com/${"a".repeat(300)}`;
    expect(firstCommentTooLong("twitter", `${"a".repeat(256)} ${link}`)).toBeUndefined();
    expect(firstCommentTooLong("twitter", `${"a".repeat(257)} ${link}`)).toContain("shorten it by 1 character ");
    expect(firstCommentTooLong("threads", "🎉".repeat(500))).toBeUndefined();
    expect(firstCommentTooLong("threads", "🎉".repeat(501))).toContain("shorten it by 1 character ");
  });
  it("takes 500 characters on Threads", () => {
    expect(firstCommentTooLong("threads", "a".repeat(500))).toBeUndefined();
    expect(firstCommentTooLong("threads", "a".repeat(501))).toBe("First comment is too long for Threads: shorten it by 1 character (limit 500).");
  });
  it.each([
    ["never read", null, undefined],
    ["read without any scope list", {}, undefined],
    ["granted", { granted_scopes: ["threads_basic", "threads_manage_replies"] }, undefined],
    ["not granted", { granted_scopes: ["threads_basic", "threads_content_publish"] }, "missing_permission"],
  ])("goes by the recorded Threads scopes: %s", async (_name, metadata, reason) => {
    const threads = { platform: "threads" as const, default_first_comment: "hi", metadata };
    expect(await firstCommentEligibility(threads, {})).toEqual({ text: "hi", ...(reason ? { reason } : {}) });
  });
  it("treats absent text as empty", async () => {
    expect(await firstCommentEligibility({ ...channel, default_first_comment: null }, {})).toEqual({
      text: "", reason: "no_text",
    });
  });
});
