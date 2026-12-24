import { describe, it, expect, vi } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";
import { workerLogger } from "./logger";

describe("worker logger", () => {
  it("logs a failed task without the query values", () => {
    const MARK = "marker-value-123";
    const error = new DrizzleQueryError("insert into t values ($1)", [MARK], new Error("deadlock detected"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    // The shape of graphile-worker's own "Failed task" line: message and stack inside the text.
    workerLogger.scope({ label: "job" }).error(`Failed task 7 (send) with error '${error.message}':\n  ${error.stack}`, { error });

    const line = log.mock.calls.flat().join(" ");
    expect(line).toContain("Failed task 7 (send)");
    expect(line).toContain("insert into t values ($1)");
    expect(line).toContain("deadlock detected");
    expect(line).not.toContain(MARK);
    log.mockRestore();
  });
});
