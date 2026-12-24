import { describe, it, expect, vi } from "vitest";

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
