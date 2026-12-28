import { describe, it, expect } from "vitest";
import { validate } from "./validate";
import type { Provider, FormatCapability } from "./types";

// A minimal fake provider exercising validate()'s capability checks. (When the meta adapter lands in
// Task 4 it gets its own publish tests; validate() itself is generic and tested here against a
// hand-built capability set mirroring Meta's reel/carousel limits.)
const caps: FormatCapability[] = [
  { format: "reel", media: { min: 1, max: 1, kinds: ["video"] }, caption: { maxLength: 2200, required: false }, mediaIngestion: "resumable_upload" },
  { format: "carousel", media: { min: 2, max: 10, kinds: ["image", "video"] }, caption: { maxLength: 2200, required: false }, mediaIngestion: "resumable_upload" },
];
const fakeProvider = { id: "meta", capabilities: () => caps } as unknown as Provider;

const media = (n: number) => Array.from({ length: n }, (_, i) => ({ mediaId: `m${i}` }));

describe("validate(provider, request)", () => {
  it("accepts a valid reel", () => {
    expect(validate(fakeProvider, { format: "reel", media: media(1), caption: "hi" }).ok).toBe(true);
  });
  it("rejects an unknown format", () => {
    expect(validate(fakeProvider, { format: "nope", media: media(1) }).ok).toBe(false);
  });
  it("says in plain words what a carousel is missing", () => {
    expect(validate(fakeProvider, { format: "carousel", media: media(1) })).toEqual({ ok: false, errors: ["Add at least 2 photos or videos for a carousel."] });
    const photosOnly = { ...fakeProvider, capabilities: () => [{ ...caps[1]!, media: { min: 2, max: 10, kinds: ["image" as const] } }] };
    expect(validate(photosOnly, { format: "carousel", media: media(1) })).toEqual({ ok: false, errors: ["Add at least 2 photos for a carousel."] });
  });
  it("rejects too many carousel items (>10)", () => {
    expect(validate(fakeProvider, { format: "carousel", media: media(11) })).toEqual({ ok: false, errors: ["A carousel can have up to 10 photos or videos."] });
  });
  it("rejects too few media for reel (0)", () => {
    expect(validate(fakeProvider, { format: "reel", media: media(0) }).ok).toBe(false);
  });
  it("rejects an over-long caption", () => {
    expect(
      validate(fakeProvider, { format: "reel", media: media(1), caption: "x".repeat(3000) }).ok,
    ).toBe(false);
  });
});

it("requires a source URL and bounded title for LinkedIn articles", async () => {
  const { linkedinProvider } = await import("./linkedin");
  const request = { format: "article", title: "Title", media: [], options: { articleUrl: "https://example.com/article" } };
  expect(validate(linkedinProvider, request).ok).toBe(true);
  for (const title of ["", " ", "a".repeat(201)]) expect(validate(linkedinProvider, { ...request, title }).ok).toBe(false);
  for (const articleUrl of ["", "file:///article", "https://user:password@example.com", "invalid"]) {
    expect(validate(linkedinProvider, { ...request, options: { articleUrl } }).ok).toBe(false);
  }
  expect(validate(linkedinProvider, { ...request, media: media(2) }).ok).toBe(false);
  expect(validate(linkedinProvider, { ...request, media: media(1) }, { mediaKinds: ["video"] }).ok).toBe(false);
});

describe("caption length", () => {
  const of = (id: string) => ({ id, capabilities: () => [{ ...caps[0]!, caption: { maxLength: 3, required: false } }] }) as unknown as Provider;
  const request = { format: "reel", media: media(1), caption: "ab🎉" };
  it("counts Unicode code points for Discord and UTF-16 units elsewhere", () => {
    expect(validate(of("discord"), request).ok).toBe(true);
    expect(validate(of("meta"), request).ok).toBe(false);
  });
});
