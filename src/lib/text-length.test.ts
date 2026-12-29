import { describe, expect, it } from "vitest";
import { textLength } from "./text-length";

describe("text length by platform", () => {
  const link = `https://example.com/${"a".repeat(300)}`;
  // Expected values come from twitter-text 3.1.0 (parseTweet().weightedLength).
  it.each([
    ["plain", "hello", 5],
    ["a long link", link, 23],
    ["a short link", "http://a.co", 23],
    ["text around links", `See ${link}, and (${link}).`, 59],
    ["a link without a scheme", "Read example.com today", 34],
    ["a decomposed letter", "cafe\u0301", 4],
    ["an emoji", "🎉", 2],
    ["a joined emoji", "👨‍👩‍👧‍👦", 2],
    ["a skin tone", "👋🏽", 2],
    ["a flag", "🇵🇱", 2],
    ["CJK", "日本", 4],
    ["Polish letters", "żółć", 4],
    ["a link that ends at a letter X leaves out", "https://example.com/日本", 27],
    ["not a link", "node.js e.g. end.Then", 21],
  ])("counts %s the way X does", (_name, text, length) => {
    expect(textLength("x", text)).toBe(length);
    expect(textLength("twitter", text)).toBe(length);
  });
  // Threads: measured on its API on 2026-12-29 (500 accepted, 501 refused); its docs say UTF-8 bytes.
  it.each(["threads", "discord"])("counts code points on %s, and a link in full", (platform) => {
    expect(textLength(platform, "ab🎉")).toBe(3);
    expect(textLength(platform, "🇵🇱")).toBe(2);
    expect(textLength(platform, "👨‍👩‍👧‍👦")).toBe(7);
    expect(textLength(platform, "żółć © 1")).toBe(8);
    expect(textLength(platform, link)).toBe(link.length);
  });
  it("counts UTF-16 units elsewhere", () => {
    expect(textLength("facebook", "ab🎉")).toBe(4);
  });
});
