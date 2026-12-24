import { describe, it, expect, vi } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";
import { DB_ERROR_TEXT } from "@/lib/redact";
import { ingestStage } from "./ingest-stream";

describe("ingestStage database errors", () => {
  it("answers with a general sentence and logs the query without its values", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new DrizzleQueryError("insert $1", ["marker-value-123"], new Error("boom"));
    await expect(ingestStage("upload", async () => { throw error; })).rejects.toMatchObject({ message: `upload: ${DB_ERROR_TEXT}`, status: 400 });
    expect(String(log.mock.calls[0])).toContain("insert $1");
    expect(String(log.mock.calls[0])).not.toContain("marker-value-123");
    log.mockRestore();
  });
});
