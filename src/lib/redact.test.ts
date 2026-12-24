import { describe, it, expect } from "vitest";
import { redactSecrets } from "./redact";
import { errorText, loggable } from "./redact";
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
