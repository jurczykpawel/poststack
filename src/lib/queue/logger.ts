import { Logger, WorkerPreset } from "graphile-worker";
import { errorText, isDbError } from "@/lib/redact";

/** graphile-worker's console logger, except that it never prints the values of a failed query. */
// graphile's default logger, taken from the preset (the package does not export it by name).
const base = WorkerPreset.worker!.logger!;

export const workerLogger = new Logger((scope) => {
  const scoped = base.scope(scope);
  return (level, message, meta) => {
    const error: unknown = meta?.error;
    let text = errorText(message);
    if (error instanceof Error && isDbError(error)) {
      // graphile puts the raw message (and stack) inside the text: keep what precedes it.
      const head = message.split(error.message)[0];
      text = `${head === message ? `${message} ` : head}${errorText(error)}`;
    }
    scoped[level === "warning" ? "warn" : level](text, meta);
  };
});
