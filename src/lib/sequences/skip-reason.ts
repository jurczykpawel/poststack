import { sql, type SQL } from "drizzle-orm";

/**
 * SQL expression grouping equal skip causes: drops the leading "Step N " and the trailing per-contact
 * detail in parentheses that the sequence-step worker writes into `last_skip_reason`.
 */
export const normalizedSkipReason = (column: SQL | { name: string }): SQL =>
  sql`regexp_replace(regexp_replace(${column}, '^Step [0-9]+ ', ''), ' \\(.*\\)$', '')`;
