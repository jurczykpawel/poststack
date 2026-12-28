import { and, eq, inArray, or } from "drizzle-orm";
import { channels, media } from "@/db/schema";
import { db } from "@/lib/db";
import { ApiError } from "@/lib/api/response";
import type { ComposeInput } from "@/lib/content/compose";
import { resolveChannelForBrandPlatform, unmappedChannelReason } from "@/lib/brands/resolve";
import { validateDeliveryRequest } from "@/lib/deliveries/service";
import { getProviderForPlatform } from "@/lib/providers";
import { photoLimit, photoListError, validate } from "@/lib/providers/validate";
import { buildCaption, mediaKind } from "@/lib/content/publish";
import { enqueueIngest } from "@/lib/media/async-ingest";
import { documentProblem, PDF_RE } from "@/lib/media/kinds";

export async function validateComposeCarousel(input: ComposeInput, workspaceId: string) {
  const urls = (input.mediaUrls ?? [input.mediaUrl]).filter(Boolean);
  if (!urls.length) return;
  await assertDocumentPosts(input, urls, workspaceId);
  // A single TikTok photo also needs the verified-domain check before anything is created.
  const format = urls.length < 2 && input.contentType !== "carousel" ? "image" : "carousel";
  if (format === "image" && (input.contentType !== "image" || !input.posts.some(p => p.platform === "tiktok"))) return;
  for (const post of input.posts) {
    if (format === "image" && post.platform !== "tiktok") continue;
    const max = urls.length > 1 ? photoLimit(getProviderForPlatform(post.platform).capabilities()) : 0;
    const assertPhotos = (kinds: string[]) => {
      const error = max ? photoListError(max, kinds) : undefined;
      if (error) throw new ApiError("invalid_request", error, 422);
    };
    assertPhotos(urls.map(url => mediaKind(null, url)));
    const request = { format: max ? "image" : format, title: input.title, media: urls.map(() => ({ mediaId: "" })), caption: buildCaption(post.description || input.baseDescription, input.baseHashtags) };
    const checked = validate(getProviderForPlatform(post.platform), request, { platform: post.platform });
    if (!checked.ok) throw new ApiError("invalid_request", checked.errors.join("; "), 422);
    const target = await resolveChannelForBrandPlatform(workspaceId, input.brand, post.platform);
    if (!target) throw new ApiError("invalid_request", await unmappedChannelReason(workspaceId, input.brand, post.platform), 422);
    const channel = await db.query.channels.findFirst({ where: and(eq(channels.workspace_id, workspaceId), eq(channels.id, target.id)) });
    const kinds: string[] = [];
    for (const [i, url] of urls.entries()) {
      const asset = await db.query.media.findFirst({ where: and(eq(media.workspace_id, workspaceId), eq(media.status, "ready"), or(eq(media.url, url), eq(media.source_url, url))) }) ?? await enqueueIngest(url, workspaceId);
      request.media[i] = { mediaId: asset.id };
      kinds.push(asset.kind);
    }
    assertPhotos(kinds);
    await validateDeliveryRequest(request, workspaceId, post.platform, true, channel);
  }
}

/** A PDF goes only to LinkedIn, as a document: said before anything is saved. */
async function assertDocumentPosts(input: ComposeInput, urls: string[], workspaceId: string) {
  const assets = await db.query.media.findMany({ where: and(eq(media.workspace_id, workspaceId), or(inArray(media.url, urls), inArray(media.source_url, urls))), columns: { kind: true, url: true, source_url: true } });
  const kinds = urls.map(url => assets.find(a => a.url === url || a.source_url === url)?.kind || (PDF_RE.test(url) ? "document" : ""));
  for (const post of input.posts) {
    const problem = documentProblem(post.platform, input.contentType || (kinds.includes("document") ? "document" : ""), kinds);
    if (problem) throw new ApiError("invalid_request", problem, 422);
  }
}
