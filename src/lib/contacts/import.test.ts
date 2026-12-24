import { describe, it, expect, vi } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";
import { DB_ERROR_TEXT } from "@/lib/redact";

const findFirst = vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgres://unused@localhost:1/unused";
  return vi.fn();
});
vi.mock("@/lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db")>()),
  db: {
    select: () => ({ from: () => ({ where: async () => [{ id: "ch" }] }) }),
    query: { contactChannels: { findFirst } },
  },
}));

const { upsertImportedContacts } = await import("./import");

describe("upsertImportedContacts row errors", () => {
  it.each(["22021", "22P05"])("replaces the database text for a NUL character (%s)", async (code) => {
    findFirst.mockRejectedValueOnce(new Error("Failed query: select ...", { cause: { code } }));
    const summary = await upsertImportedContacts([{ channel_id: "ch", platform_sender_id: "a\u0000" }], "ws");
    expect(summary.results[0].error).toBe("Text must not contain NUL (\\u0000) characters.");
  });
});

describe("upsertImportedContacts database errors", () => {
  it("returns a general sentence and logs the query without its values", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    findFirst.mockRejectedValueOnce(new DrizzleQueryError("select $1", ["marker-value-123"], new Error("connection lost")));
    const summary = await upsertImportedContacts([{ channel_id: "ch", platform_sender_id: "a" }], "ws");
    expect(summary.results[0].error).toBe(DB_ERROR_TEXT);
    expect(String(log.mock.calls[0])).toContain("select $1");
    expect(String(log.mock.calls[0])).not.toContain("marker-value-123");
    log.mockRestore();
  });
});
