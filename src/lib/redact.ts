// PSA13 — strip secrets from any string before it is persisted (last_error / needs_reauth_reason),
// emitted to a user-registered webhook, or logged. Provider error text / undici error URLs can echo
// back a token (e.g. Graph calls carry access_token in the query); this is the single egress chokepoint.
const PATTERNS: [RegExp, string][] = [
  // query-string / form: access_token=…  client_secret=…  refresh_token=…
  [/(?<![\w])((?:access_token|client_secret|refresh_token)=)[^&\s"'#]+/gi, "$1[REDACTED]"],
  // JSON: "access_token":"…"
  [/("(?:access_token|client_secret|refresh_token)"\s*:\s*")[^"]+/gi, "$1[REDACTED]"],
  // Authorization: Bearer <token>
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]"],
];

/** Replace known token/secret patterns in `s` with `[REDACTED]`. Safe to call on any error string. */
export function redactSecrets(s: string): string {
  return PATTERNS.reduce((acc, [re, rep]) => acc.replace(re, rep), s);
}

// Database errors in logs. Drizzle's message ends with `params: <every bound value>`, and Postgres
// repeats values in `detail`, `where` and in class 22 (bad input value) messages. A log line keeps
// what an operator needs (SQL with placeholders, SQLSTATE, table/column/constraint, cause) instead.
type DbError = Error & {
  query?: unknown; params?: unknown; severity?: unknown; code?: unknown;
  table?: string; column?: string; constraint?: string;
};

const isQueryError = (e: DbError) => typeof e.query === "string" && Array.isArray(e.params);
const isPgError = (e: DbError) => typeof e.severity === "string" && typeof e.code === "string";

/** `err` and its `cause` chain (bounded, so a self-referencing cause cannot loop). */
function chain(err: unknown): unknown[] {
  const links = [err];
  while (links.length < 5 && links.at(-1) instanceof Error && (links.at(-1) as Error).cause != null) {
    links.push((links.at(-1) as Error).cause);
  }
  return links;
}

export function isDbError(err: unknown): boolean {
  return chain(err).some((e) => e instanceof Error && (isQueryError(e) || isPgError(e)));
}

/** The same params tail when the message already travels as a string (copied, stored, re-thrown). */
const stripParams = (s: string) => s.replace(/(Failed query: [\s\S]*?)\nparams: [\s\S]*/, "$1");

function describeLink(e: unknown): string {
  if (!(e instanceof Error)) return stripParams(String(e));
  const db = e as DbError;
  if (isQueryError(db)) return `Failed query: ${String(db.query)}`;
  if (!isPgError(db)) return stripParams(db.message);
  const fields = (["table", "column", "constraint"] as const).flatMap((k) => (db[k] ? [`${k}=${db[k]}`] : []));
  const message = String(db.code).startsWith("22") ? "invalid data value" : db.message;
  return [`SQLSTATE ${db.code}`, ...fields, message].join(" ");
}

/** Log text for any thrown value. Errors unrelated to the database keep their message. */
export function errorText(err: unknown): string {
  if (!isDbError(err)) return stripParams(err instanceof Error ? err.message : String(err));
  const links = chain(err);
  const parts = links.map((e, i) => {
    let text = describeLink(e);
    // A wrapper often copies its cause's message, values included — the cause is described anyway.
    for (const inner of links.slice(i + 1)) {
      if (inner instanceof Error && inner.message) text = text.replace(inner.message, "").replace(/[:\s]+$/, "");
    }
    return text;
  });
  return parts.filter(Boolean).join(" | cause: ").replace(/[\r\n]+/g, " ");
}

/** For `console.error("…", loggable(err))`: other errors pass through whole, stack included. */
export function loggable(err: unknown): unknown {
  if (isDbError(err)) return errorText(err);
  const text = err instanceof Error ? err.message : String(err);
  return stripParams(text) === text ? err : stripParams(text);
}
