import type { InsightFailure } from "./types";

async function readBody(response: Response, signal: AbortSignal, maxBytes: number): Promise<string> {
  if (Number(response.headers.get("content-length")) > maxBytes) { await response.body?.cancel(); throw new Error("Insights response too large"); }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing insights body");
  let size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) { await reader.cancel(); throw new Error("Insights response too large"); }
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } finally { signal.removeEventListener("abort", abort); reader.releaseLock(); }
}

/**
 * The one guarded GET of the connectors: bearer header, no redirects, time and size bounds.
 * `read` classifies the answer; what it cannot classify becomes a failure here.
 */
export async function guardedGet<T>(url: URL, token: string, read: (response: Response, body: (maxBytes: number) => Promise<string>) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, { method: "GET", redirect: "error", signal: controller.signal, headers: { Authorization: `Bearer ${token}` } });
    return await read(response, (maxBytes) => readBody(response, controller.signal, maxBytes));
  } catch (error) {
    if (error && typeof error === "object" && "kind" in error) throw error;
    throw { kind: controller.signal.aborted || error instanceof TypeError ? "transient" : "unknown", retryAfterSeconds: null } satisfies InsightFailure;
  } finally { clearTimeout(timer); }
}
