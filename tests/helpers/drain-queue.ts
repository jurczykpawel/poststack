import { runOnce, type RunnerOptions, type TaskList } from "graphile-worker";
import type { Pool } from "pg";

// graphile-worker does not await `completeJob`, so `runOnce` can resolve while a finished job is still locked.
export async function settledJobs(pool: Pool, timeoutMs = 10_000) {
  for (const until = performance.now() + timeoutMs; ;) {
    const { rows } = await pool.query("SELECT id, task_identifier, attempts FROM graphile_worker.jobs WHERE locked_at IS NOT NULL");
    if (!rows.length) return;
    if (performance.now() >= until) throw new Error(`Jobs still locked after ${timeoutMs} ms: ${JSON.stringify(rows)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Callers own the queue (serial integration files with per-test cleanup).
export async function drainQueue(options: RunnerOptions & { taskList: TaskList }, pool: Pool): Promise<void> {
  for (let pass = 0; pass < 10; pass++) {
    await runOnce(options);
    await settledJobs(pool);
    const { rows } = await pool.query(
      "SELECT id, key, attempts FROM graphile_worker.jobs WHERE task_identifier=ANY($1) AND run_at<=now() AND attempts<max_attempts",
      [Object.keys(options.taskList)],
    );
    if (!rows.length) return;
    if (pass === 9) throw new Error(`Queue did not become idle: ${JSON.stringify(rows)}`);
  }
}
