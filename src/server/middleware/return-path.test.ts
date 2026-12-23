import { describe, expect, it } from "vitest";
import { safeReturnPath } from "./return-path";

describe("safeReturnPath", () => {
  it.each([
    "/content",
    "/content?status=failed&page=2",
    "/inbox/7b0c2f0e-6f0a-4a53-9f6e-0c3f5a6b7c8d",
    "/oauth/authorize?client_id=x",
    "/loginhistory",
    "/oauth/authorize?client_id=x&state=a\\b",
    `/oauth/authorize?client_id=x&state=${"a".repeat(4000)}`,
  ])("keeps %s", (path) => {
    expect(safeReturnPath(path)).toBe(path);
  });

  it("drops the fragment and resolves dot segments", () => {
    expect(safeReturnPath("/a/../content?q=1#top")).toBe("/content?q=1");
  });

  it.each([
    "https://evil.example", "//evil.example", "/\\evil.example", "\\\\evil.example", "/\t/evil.example",
    "/\n/evil.example", "/.//evil.example", "/x/..//evil.example", "/%2e//evil.example", "javascript:alert(1)",
    "content", " /content", "", "/login", "/login?next=/login", "/login/", "/register", "/register/x", "/logout",
    "/x/../login", "/%6Cogin", "/api", "/api/v1/posts", "/%61pi/v1/posts", "/bad%",
  ])("refuses %j", (value) => {
    expect(safeReturnPath(value)).toBeNull();
  });

  it("refuses a missing value", () => {
    expect(safeReturnPath(undefined)).toBeNull();
  });

  it.each(["/%2F%2Fevil.example", "/%5Cevil.example", "/%252F%252Fevil.example", "/%255Cevil.example", "/content?to=//evil.example"])(
    "never leaves this instance for %s",
    (value) => {
      const path = safeReturnPath(value);
      if (path !== null) expect(new URL(path, "https://app.example").origin).toBe("https://app.example");
    },
  );
});
