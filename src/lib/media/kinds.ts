/** What a media library file is. `document` is a PDF, which only LinkedIn publishes. */
export const MEDIA_KINDS = ["video", "image", "document"] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export const DOCUMENT_MAX_BYTES = 100 * 1024 * 1024;
export const PDF_RE = /\.pdf([?#]|$)/i;

export const DOCUMENT_LINKEDIN_ONLY = "A PDF works only on LinkedIn.";
export const UNNAMED_DOCUMENT = "PDF document";
export const DOCUMENT_ONE_FILE = "A document post takes exactly one PDF.";

/** Why this file cannot go out this way, or undefined. A file still downloading has no kind yet. */
export function documentProblem(platform: string, format: string, kinds: string[]): string | undefined {
  const pdf = kinds.includes("document");
  if (!pdf && format !== "document") return;
  if (platform !== "linkedin") return `${DOCUMENT_LINKEDIN_ONLY} Turn off the other platforms or remove the PDF.`;
  if (kinds.length > 1) return DOCUMENT_ONE_FILE;
  if (format !== "document") return 'This is a PDF. Set contentType to "document".';
  if (kinds.some((kind) => kind && kind !== "document")) return "A document post takes one PDF file.";
}

/** The name alone: no folders, control or direction characters, at most 255 characters. */
export function cleanFileName(name: string | null | undefined): string | null {
  const last = name?.split(/[/\\]/).pop()?.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, "").trim();
  return last ? last.slice(0, 255) : null;
}

export function fileNameFromUrl(url: string): string | null {
  const last = URL.parse(url)?.pathname.split("/").pop();
  if (!last) return null;
  try { return cleanFileName(decodeURIComponent(last)); } catch { return cleanFileName(last); }
}
