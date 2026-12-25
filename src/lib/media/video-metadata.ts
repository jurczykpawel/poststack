import { execFile } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** ffprobe fields `displaySize` reads, appended to `-show_entries`. */
export const ROTATION_ENTRIES = "stream_tags=rotate:stream_side_data=rotation";

type ProbeStream = { width?: number; height?: number; tags?: { rotate?: string; ROTATE?: string }; side_data_list?: { rotation?: number }[] };

/** A quarter turn is stored as metadata only: the size the video is displayed at. */
export function displaySize(stream: ProbeStream | undefined): { width?: number; height?: number } {
  const rotation = stream?.side_data_list?.find(data => data.rotation !== undefined)?.rotation
    ?? stream?.tags?.rotate ?? stream?.tags?.ROTATE ?? 0;
  const turned = Math.abs(Number(rotation)) % 180 === 90;
  return { width: turned ? stream?.height : stream?.width, height: turned ? stream?.width : stream?.height };
}

/** Probe local bytes only; unreadable metadata stays unknown. */
export async function videoMetadata(bytes: Uint8Array | string): Promise<{ durationSec?: number; width?: number; height?: number }> {
  const directory = await mkdtemp(join(tmpdir(), "poststack-probe-"));
  try {
    const file = typeof bytes === "string" ? bytes : join(directory, "video");
    if (typeof bytes !== "string") await writeFile(file, bytes);
    const { stdout } = await run("ffprobe", [
      "-v", "error", "-protocol_whitelist", "file,pipe", "-show_entries", `format=duration:stream=width,height:${ROTATION_ENTRIES}`,
      "-of", "json", "-select_streams", "v:0", file,
    ], { timeout: 10_000, maxBuffer: 16 * 1024 });
    const metadata = JSON.parse(stdout);
    const seconds = Number(metadata.format?.duration);
    const stream = metadata.streams?.[0];
    return {
      durationSec: Number.isFinite(seconds) && seconds > 0 && seconds <= 2147483647 ? Math.ceil(seconds) : undefined,
      ...displaySize(stream),
    };
  } catch {
    return {};
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
