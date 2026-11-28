import { createContent, createPost } from "./service";
import type { EditorialPlatform } from "@/lib/brands/platforms";
import { tiktokPostSettings, youtubePostSettings, type TikTokPostSettings, type YouTubePostSettings, type AutoReplyInput } from "./schemas";

const VIDEO_RE = /\.(mp4|mov|webm|m4v)(\?|$)/i;
const VIDEO_TYPES = new Set(["reel", "short", "video"]);

export interface ComposePostInput extends TikTokPostSettings, YouTubePostSettings {
  platform: EditorialPlatform;
  description?: string;
  hashtags?: string;
  // COMPOSE2: per-post automation set at authoring time (null/absent = inherit the channel default).
  firstComment?: string | null;
  autoStory?: boolean | null;
  autoStoryMode?: "card" | "media" | null;
  autoReply?: AutoReplyInput | null;
}

export interface ComposeInput {
  brand: string; // brand key → content.profile (drives channel resolution at publish time)
  title: string;
  contentType?: string;
  articleUrl?: string;
  mediaUrl: string;
  mediaUrls?: string[];
  coverUrl?: string;
  baseDescription?: string;
  baseHashtags?: string;
  language?: string;
  posts: ComposePostInput[];
}

/** Whether the single media asset is a video (→ video_url) or an image (→ media_url). */
export function isVideoMedia(mediaUrl: string, contentType?: string): boolean {
  if (contentType && VIDEO_TYPES.has(contentType.trim().toLowerCase())) return true;
  return VIDEO_RE.test(mediaUrl);
}

/**
 * Author a new content item + one editorial post per selected platform, in a workspace. Authoring
 * only — no publish. A draft may have no media and no platforms yet; the caller validates per mode. Produces rows identical to the importer's, so the publish cockpit resolves each
 * platform's channel from the brand with zero extra wiring.
 */
export async function composeContent(input: ComposeInput, workspaceId: string): Promise<{ contentId: string; postIds: string[] }> {
  if (!input.brand?.trim()) throw new Error("brand is required");
  if (!input.title?.trim()) throw new Error("title is required");
  const urls = (input.mediaUrls ?? [input.mediaUrl]).filter(Boolean);
  const carousel = urls.length > 1 || input.contentType === "carousel";
  const video = isVideoMedia(input.mediaUrl, input.contentType);

  const content = await createContent(
    {
      title: input.title.trim(),
      contentType: carousel ? "carousel" : input.contentType,
      profile: input.brand.trim(),
      baseDescription: input.baseDescription,
      baseHashtags: input.baseHashtags,
      mediaUrls: carousel ? urls : [input.mediaUrl, input.coverUrl].filter((url): url is string => !!url),
      status: "draft",
    },
    workspaceId,
  );

  const postIds: string[] = [];
  for (const p of input.posts) {
    const post = await createPost(
      {
        ...tiktokPostSettings.parse(p),
        ...youtubePostSettings.parse(p),
        contentId: content.id,
        language: input.language,
        platform: p.platform,
        ...(input.contentType === "article" ? { articleUrl: input.articleUrl, title: input.title } : {}),
        description: p.description?.trim() || input.baseDescription,
        hashtags: p.hashtags?.trim() || input.baseHashtags,
        ...(carousel ? { mediaUrls: urls } : !input.mediaUrl ? {} : video ? { videoUrl: input.mediaUrl } : { mediaUrl: input.mediaUrl }),
        coverUrl: input.coverUrl,
        status: "planned",
        // COMPOSE2: per-post automation. Omit when absent so the column stays NULL (inherit default);
        // pass an explicit value (incl. false / empty string) when the author set one.
        ...(p.firstComment != null ? { firstComment: p.firstComment } : {}),
        ...(p.autoStory != null ? { autoStory: p.autoStory } : {}),
        ...(p.autoStoryMode != null ? { autoStoryMode: p.autoStoryMode } : {}),
        ...(p.autoReply != null ? { autoReply: p.autoReply } : {}),
      },
      workspaceId,
    );
    postIds.push(post.id);
  }
  return { contentId: content.id, postIds };
}
