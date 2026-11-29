type Detail = { path?: unknown; message?: unknown };

/** One sentence: capital first letter, a single closing period (never ".."). */
export function asSentence(message: string): string {
  const text = message.trim();
  if (!text) return text;
  const capital = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?…]$/.test(capital) ? capital : `${capital}.`;
}

/**
 * The text a form shows for a failed API call: the field messages when there are any (each one a
 * sentence, at most three), else the envelope message. Field messages are human already — schemas
 * write their own, the rest come from the global map in `@/lib/validation/messages`.
 */
export function formErrorText(body: unknown, fallback: string): string {
  const e = (body as { error?: { message?: string; details?: unknown } } | null)?.error;
  if (!e) return fallback;
  const parts = Array.isArray(e.details)
    ? (e.details as Detail[]).filter((d) => typeof d?.message === "string" && d.message.trim()).map((d) => asSentence(String(d.message)))
    : [];
  return parts.length ? [...new Set(parts)].slice(0, 3).join(" ") : e.message ?? fallback;
}
