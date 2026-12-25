// How long the app waits for the license server (both requests of one check).
export const LICENSE_WAIT = {
  totalMs: 3_000, // key list + revocation list together, when saved keys exist
  requestMs: 10_000, // one request, headers and body; also the wait when no keys are saved yet
  minMs: 250, // the second request's wait when the first used up the total
};
const RETRY_AFTER_MS = 300_000; // how long a failed address is not asked again (saved data is used)

export type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * One license-server endpoint: parallel callers share a request (`recheck` starts a new one), and each waits only as long as it asks.
 * A request outlives that wait up to `requestMs`, so a late answer still reaches the caller's cache.
 */
export function licenseEndpoint<T>() {
  const pending = new Map<string, Promise<T>>();
  const failedAt = new Map<string, number>();
  return {
    failedRecently: (url: string, nowMs: number) => nowMs - (failedAt.get(url) ?? -Infinity) < RETRY_AFTER_MS,
    async ask(url: string, nowMs: number, waitMs: number, recheck: boolean | undefined, load: (signal: AbortSignal) => Promise<T>): Promise<T> {
      let request = recheck ? undefined : pending.get(url);
      if (!request) {
        request = load(AbortSignal.timeout(LICENSE_WAIT.requestMs)).finally(() => pending.get(url) === request && pending.delete(url));
        pending.set(url, request);
        request.then(() => failedAt.delete(url), () => {});
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const late = new Promise<never>((_, reject) => (timer = setTimeout(reject, waitMs, new Error("license server timeout"))));
        return await Promise.race([request, late]);
      } catch (error) {
        failedAt.set(url, nowMs);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
    reset(): void {
      pending.clear();
      failedAt.clear();
    },
  };
}
