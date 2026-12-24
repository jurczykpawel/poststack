import { getMedia } from "@/lib/media/service";
import { PermanentError } from "@/lib/providers/errors";
import type { MediaRef } from "@/lib/providers/types";

export class MediaIngestingError extends Error {}

/** Percent-decoded for a message; left as written if malformed or if decoding would add control characters. */
function readable(text: string): string {
  try {
    const decoded = decodeURIComponent(text);
    return /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(decoded) ? text : decoded;
  } catch {
    return text;
  }
}

/** The file name in the source address, else the address itself; never its query or credentials. */
function sourceName(sourceUrl?: string | null): string {
  const url = sourceUrl ? URL.parse(sourceUrl) : null;
  if (!url) return "";
  const last = url.pathname.split("/").pop()!;
  return ` "${/\.\w+$/.test(last) ? readable(last) : url.origin + readable(url.pathname)}"`;
}

/** Resolve media refs to public URLs, scoped to the workspace (a ref to another tenant's media
 *  resolves to "not found"). */
export async function resolveMedia(media: MediaRef[], workspaceId: string): Promise<string[]> {
  return (await resolveMediaDetails(media, workspaceId)).map(row => row.url);
}

export async function resolveMediaDetails(media: MediaRef[], workspaceId: string) {
  const rows: { url: string; kind: string; durationSec: number | null; width: number | null; height: number | null }[] = [];
  for (const [i, m] of media.entries()) {
    const row = await getMedia(m.mediaId, workspaceId);
    const place = media.length > 1 ? ` ${i + 1} of ${media.length}` : "";
    const name = sourceName(row?.source_url);
    const file = `${place || name ? "Media file" : "The media file"}${place}${name}`;
    if (!row) throw new PermanentError(`${file} no longer exists`);
    if (row.status === "ingesting") throw new MediaIngestingError(`${file} is still downloading`);
    // Stored errors start with the internal ingest step ("download: …").
    const cause = row.error?.replace(/^(download|probe|upload|temp|hash): /, "");
    if (row.status !== "ready") throw new PermanentError(`${file} could not be prepared${cause ? `: ${cause}` : ""}`);
    rows.push({ url: row.url, kind: row.kind, durationSec: row.duration_sec, width: row.width, height: row.height });
  }
  return rows;
}
