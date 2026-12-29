import { and, eq } from "drizzle-orm";
import { assertCollaboratorsLicensed, createContent, createPost } from "./service";
import { ApiError } from "@/lib/api/response";
import { db } from "@/lib/db";
import { assertImageCover } from "@/lib/media/service";
import { content as contentTable, posts as postsTable } from "@/db/schema";
import type { EditorialPlatform } from "@/lib/brands/platforms";
import { VIDEO_TYPES, instagramPostSettings, tiktokPostSettings, youtubePostSettings, type InstagramPostSettings, type TikTokPostSettings, type YouTubePostSettings, type AutoReplyInput } from "./schemas";

const VIDEO_RE = /\.(mp4|mov|webm|m4v)(\?|$)/i;

export interface ComposePostInput extends TikTokPostSettings, YouTubePostSettings, InstagramPostSettings {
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

const DRAFT_FINISHED_MSG = "This draft was already finished, so nothing was saved. Open it from Content to see it.";

/** Whether the single media asset is a video (→ video_url) or an image (→ media_url). */
export function isVideoMedia(mediaUrl: string, contentType?: string): boolean {
  if (contentType && VIDEO_TYPES.has(contentType.trim().toLowerCase())) return true;
  return VIDEO_RE.test(mediaUrl);
}

/**
 * Author a new content item + one editorial post per selected platform, in a workspace. Authoring
 * only — no publish. A draft may have no media and no platforms yet; the caller validates per mode. Produces rows identical to the importer's, so the publish cockpit resolves each
 * platform's channel from the brand with zero extra wiring. With `draftId`, that saved draft is updated
 * and gets the posts instead; it must still be a draft without any.
 */
export async function composeContent(input: ComposeInput, workspaceId: string, draftId?: string): Promise<{ contentId: string; postIds: string[] }> {
  if (!input.brand?.trim()) throw new Error("brand is required");
  if (!input.title?.trim()) throw new Error("title is required");
  await assertImageCover(db, workspaceId, input.coverUrl); // before anything is written
  for (const p of input.posts) await assertCollaboratorsLicensed(p.instagramCollaborators);
  const urls = (input.mediaUrls ?? [input.mediaUrl]).filter(Boolean);
  const carousel = urls.length > 1 || input.contentType === "carousel";
  const video = isVideoMedia(input.mediaUrl, input.contentType);

  const title = input.title.trim();
  const contentType = carousel ? "carousel" : input.contentType;
  const profile = input.brand.trim();
  const mediaUrls = carousel ? urls : [input.mediaUrl, input.coverUrl].filter((url): url is string => !!url);

  const addPosts = async (contentId: string, tx?: Parameters<typeof createPost>[3]) => {
    const postIds: string[] = [];
    for (const p of input.posts) {
      const post = await createPost(
        {
          ...tiktokPostSettings.parse(p),
          ...youtubePostSettings.parse(p),
          ...instagramPostSettings.parse(p),
          contentId,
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
        undefined,
        tx,
      );
      postIds.push(post.id);
    }
    return { contentId, postIds };
  };

  if (!draftId) {
    const content = await createContent(
      { title, contentType, profile, baseDescription: input.baseDescription, baseHashtags: input.baseHashtags, mediaUrls, status: "draft" },
      workspaceId,
    );
    return addPosts(content.id);
  }
  return db.transaction(async (tx) => {
    // The row lock makes a second submit wait here and then see the posts of the first one.
    const [row] = await tx.select({ status: contentTable.status }).from(contentTable)
      .where(and(eq(contentTable.id, draftId), eq(contentTable.workspace_id, workspaceId))).for("update");
    const post = await tx.query.posts.findFirst({ where: and(eq(postsTable.content_id, draftId), eq(postsTable.workspace_id, workspaceId)), columns: { id: true } });
    if (row?.status !== "draft" || post) throw new ApiError("conflict", DRAFT_FINISHED_MSG, 409);
    await tx.update(contentTable).set({
      title, content_type: contentType, profile, media_urls: mediaUrls,
      base_description: input.baseDescription ?? null, base_hashtags: input.baseHashtags ?? null, updated_at: new Date(),
    }).where(and(eq(contentTable.id, draftId), eq(contentTable.workspace_id, workspaceId)));
    return addPosts(draftId, tx);
  });
}
