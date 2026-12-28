const EXT_BY_MIME: Record<string, string> = {
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

export function extForMime(mime: string | undefined): string {
  return (mime && EXT_BY_MIME[mime]) ?? "bin";
}

/** A content address: lowercase SHA-256 hex digest. */
export const SHA256_HEX = /^[0-9a-f]{64}$/;

export function casKey(hash: string, mime: string | undefined): string {
  return `media/sha256/${hash}.${extForMime(mime)}`;
}
