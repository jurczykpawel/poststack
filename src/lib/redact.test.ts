import { describe, it, expect } from "vitest";
import { redactSecrets } from "./redact";
import { errorText, loggable, publicErrorText, DB_ERROR_TEXT } from "./redact";
import pg from "pg";
import { DrizzleQueryError } from "drizzle-orm";

describe("redactSecrets [PSA13]", () => {
  it("redacts tokens/secrets in query-string, JSON, and Bearer forms", () => {
    const q = redactSecrets("GET https://graph.facebook.com/x?fields=y&access_token=EAABIGSECRET123 -> 400");
    expect(q).toContain("access_token=[REDACTED]");
    expect(q).not.toContain("EAABIGSECRET123");

    const j = redactSecrets('upstream said {"access_token":"SECRETV","ok":false}');
    expect(j).toContain('"access_token":"[REDACTED]"');
    expect(j).not.toContain("SECRETV");

    expect(redactSecrets("client_secret=abc123def&grant_type=x")).toContain("client_secret=[REDACTED]");
    expect(redactSecrets("refresh_token=rt-9988")).toContain("refresh_token=[REDACTED]");
    expect(redactSecrets("Authorization: Bearer abc123.def-456ghi")).toContain("Bearer [REDACTED]");
  });

  it("leaves benign error strings untouched", () => {
    expect(redactSecrets("rate limited by provider (429)")).toBe("rate limited by provider (429)");
    expect(redactSecrets("Meta token invalid: error code 190")).toBe("Meta token invalid: error code 190");
  });
});

describe("database errors in logs", () => {
  const MARK = "marker-value-123";
  const SQL = `update "users" set "password_hash" = $1 where "id" = $2`;
  const pgError = (code: string, message: string) =>
    Object.assign(new pg.DatabaseError(message, 0, "error"), {
      severity: "ERROR", code, table: "users", constraint: "users_email_key",
      detail: `Key (email)=(${MARK}) already exists.`, where: `value ${MARK}`,
    });
  const queryError = (cause = pgError("23505", `duplicate key value violates unique constraint "users_email_key"`)) =>
    new DrizzleQueryError(SQL, [MARK, `${MARK}\nsecond line`], cause);

  it("describes the query and the cause without any value", () => {
    const text = errorText(queryError());
    expect(text).toContain(SQL);
    expect(text).toContain("23505");
    expect(text).toContain("table=users");
    expect(text).toContain("constraint=users_email_key");
    expect(text).toContain("duplicate key value");
    expect(text).not.toContain(MARK);
  });

  it("follows nested causes and drops the message copied by a wrapper", () => {
    const inner = queryError();
    const text = errorText(new Error(`publish failed: ${inner.message}`, { cause: inner }));
    expect(text).toContain("publish failed");
    expect(text).toContain("23505");
    expect(text).not.toContain(MARK);
  });

  it("logs the code instead of the message for invalid-value errors", () => {
    const cause = pgError("22P02", `invalid input syntax for type uuid: "${MARK}"`);
    for (const err of [queryError(cause), cause]) {
      expect(errorText(err)).toContain("22P02");
      expect(errorText(err)).not.toContain(MARK);
    }
  });

  it("strips the values from a message that was already turned into a string", () => {
    expect(errorText(queryError().message)).not.toContain(MARK);
    expect(errorText(String(queryError()))).not.toContain(MARK);
  });

  it("leaves other errors as they were", () => {
    const err = new Error("Graph API said no");
    expect(errorText(err)).toBe("Graph API said no");
    expect(errorText("plain")).toBe("plain");
    expect(loggable(err)).toBe(err);
    expect(loggable(queryError())).toBe(errorText(queryError()));
  });
});

describe("database errors in texts that leave the log", () => {
  const MARK = "marker-value-123";
  const dbError = () => new DrizzleQueryError("select $1", [MARK], new Error("boom"));

  it("uses one general sentence for a database error, also when wrapped", () => {
    expect(publicErrorText(dbError())).toBe(DB_ERROR_TEXT);
    expect(publicErrorText(new Error(`save failed: ${MARK}`, { cause: dbError() }))).toBe(DB_ERROR_TEXT);
    expect(publicErrorText(new Error(`save failed: ${dbError().message}`))).toBe(DB_ERROR_TEXT);
  });

  it("keeps the text of every other error", () => {
    expect(publicErrorText(new Error("rate limited (429)"))).toBe("rate limited (429)");
    expect(publicErrorText("plain")).toBe("plain");
    expect(publicErrorText(undefined, "import failed")).toBe("import failed");
  });

  it("names table, column and constraint only when they are strings", () => {
    const err = Object.assign(new pg.DatabaseError("duplicate key", 0, "error"), { severity: "ERROR", code: "23505", line: 12, column: 37 });
    expect(errorText(err)).toBe("SQLSTATE 23505 duplicate key");
  });

  it("describes database errors held by an AggregateError without values", () => {
    const err = new AggregateError([dbError(), new Error("socket closed")], "2 writes failed");
    for (const text of [errorText(err), String(loggable(err)), errorText(new Error("job", { cause: err }))]) {
      expect(text).toContain("select $1");
      expect(text).toContain("socket closed");
      expect(text).not.toContain(MARK);
    }
    expect(publicErrorText(err)).toBe(DB_ERROR_TEXT);
  });
});
