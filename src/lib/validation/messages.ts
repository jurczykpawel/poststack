import { z } from "zod";

/**
 * Human validation messages for every zod schema without its own message. zod's defaults
 * ("Too small: expected string to have >=20 characters") reach people through the panel and the
 * API's `details`, so this replaces them once, globally, with "<Field> must be at least 20 characters".
 * A message written in a schema always wins over this map.
 */

const LABELS: Record<string, string> = {
  mediaUrl: "Media URL", coverUrl: "Cover URL", articleUrl: "Article URL", url: "URL",
  baseDescription: "Description", baseHashtags: "Hashtags", value: "Keyword", content: "Step text",
  text: "Reply text", custom_prompt: "Custom prompt", channel_id: "Channel", sequence_id: "Sequence",
  post_id: "Post ID", sha256: "SHA-256", mime: "MIME type",
};

/** A readable name for the field a validation detail points at (its last named path segment). */
export function fieldLabel(path: unknown): string {
  const last = (Array.isArray(path) ? path : [path])
    .filter((p): p is string => typeof p === "string" && p !== "").pop();
  if (!last) return "Value";
  if (LABELS[last]) return LABELS[last];
  const words = last.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const list = (values: readonly unknown[]) => values.map(String).join(", ");

type Issue = Parameters<NonNullable<z.core.$ZodConfig["customError"]>>[0];

export function humanMessage(issue: Issue): string | undefined {
  const field = fieldLabel(issue.path);
  const i = issue as Issue & {
    origin?: string; minimum?: number | bigint; maximum?: number | bigint; format?: string;
    expected?: string; values?: readonly unknown[]; options?: readonly unknown[]; discriminator?: string;
  };
  const min = Number(i.minimum), max = Number(i.maximum);
  switch (issue.code) {
    case "too_small":
      if (i.origin === "string") return min <= 1 ? `${field} is required` : `${field} must be at least ${count(min, "character")}`;
      if (i.origin === "array" || i.origin === "set") return `${field} must have at least ${count(min, "item")}`;
      if (i.origin === "number" || i.origin === "int" || i.origin === "bigint") return `${field} must be at least ${min}`;
      return undefined;
    case "too_big":
      if (i.origin === "string") return `${field} must be at most ${count(max, "character")}`;
      if (i.origin === "array" || i.origin === "set") return `${field} must have at most ${count(max, "item")}`;
      if (i.origin === "number" || i.origin === "int" || i.origin === "bigint") return `${field} must be at most ${max}`;
      return undefined;
    case "invalid_type":
      if (issue.input === undefined) return `${field} is required`;
      if (i.expected === "int") return `${field} must be a whole number`;
      if (i.expected === "number") return `${field} must be a number`;
      if (i.expected === "string") return `${field} must be text`;
      if (i.expected === "boolean") return `${field} must be true or false`;
      if (i.expected === "array") return `${field} must be a list`;
      return `${field} is invalid`;
    case "invalid_format":
      if (i.format === "email") return `${field} must be a valid email address`;
      if (i.format === "url") return `${field} must be a valid URL`;
      if (i.format === "uuid" || i.format === "guid") return `${field} must be a valid ID`;
      if (i.format === "datetime" || i.format === "date") return `${field} must be a valid date`;
      return `${field} has an invalid format`;
    case "invalid_value":
      return i.values?.length === 1 ? `${field} must be ${String(i.values[0])}` : `${field} must be one of: ${list(i.values ?? [])}`;
    case "invalid_union":
      return i.discriminator && i.options?.length ? `${field} must be one of: ${list(i.options)}` : `${field} is invalid`;
    default:
      return undefined;
  }
}

z.config({ customError: humanMessage });
