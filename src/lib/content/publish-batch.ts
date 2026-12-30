import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { posts, content as contentTable } from "@/db/schema";
import { ApiError } from "@/lib/api/response";
import { resolveChannelForBrandPlatform, unmappedChannelReason } from "@/lib/brands/resolve";
import type { AuditActor } from "@/lib/audit";
import { publishPost, TIKTOK_CONSENT_REQUIRED, type PublishPostDeps } from "./publish";

export const ARTICLE_URL_NEEDED = "Add the article URL before publishing";
export const TIKTOK_TICK_CONSENT = "Tick the TikTok confirmation on this post, then try again.";

/** A person publishing from the dashboard: who it is and what they confirmed, as `postId:channelId:updatedAt`. */
export interface BatchConsent { actor: AuditActor; confirmed: string[] }

export type ResolveResult = { channelId: string; label: string } | { reason: string };

/**
 * Resolve the channel an editorial post should publish to, from its content's brand
 * (`content.profile`) and the post's platform — workspace-scoped. This is what makes the cockpit
 * "channel already chosen". Returns a human reason when it can't (no brand / unmapped slot).
 */
export async function resolveBrandChannelForPost(postId: string, workspaceId: string): Promise<ResolveResult> {
  const post = await db.query.posts.findFirst({ where: and(eq(posts.id, postId), eq(posts.workspace_id, workspaceId)) });
  if (!post) return { reason: "Post not found" };
  if (!post.content_id) return { reason: "Post is not linked to content" };
  const content = await db.query.content.findFirst({ where: and(eq(contentTable.id, post.content_id), eq(contentTable.workspace_id, workspaceId)) });
  const brandKey = content?.profile?.trim();
  if (!brandKey) return { reason: "Content has no brand — set its profile" };
  const ch = await resolveChannelForBrandPlatform(workspaceId, brandKey, post.platform);
  if (!ch) return { reason: await unmappedChannelReason(workspaceId, brandKey, post.platform) };
  if (content?.content_type === "article" && !post.article_url) return { reason: ARTICLE_URL_NEEDED };
  return { channelId: ch.id, label: ch.label };
}

export type PostPublishResult =
  | { postId: string; ok: true; deliveryId: string }
  | { postId: string; ok: false; reason: string };

/**
 * Publish (or schedule) many editorial posts, each to its own brand-resolved channel, in a workspace.
 * Best-effort: one post's failure never blocks the rest — each is reported.
 */
export async function publishPosts(
  postIds: string[],
  when: "now" | string,
  workspaceId: string,
  deps?: PublishPostDeps,
  consent?: BatchConsent,
): Promise<PostPublishResult[]> {
  const out: PostPublishResult[] = [];
  for (const postId of postIds) {
    const target = await resolveBrandChannelForPost(postId, workspaceId);
    if ("reason" in target) {
      out.push({ postId, ok: false, reason: target.reason });
      continue;
    }
    const seen = consent?.confirmed.find((value) => value.startsWith(`${postId}:`))?.slice(postId.length + 1);
    const input = { postId, channelId: target.channelId, when,
      ...(consent ? { actor: consent.actor, tiktokConsent: seen !== undefined, consentSeen: seen } : {}) };
    try {
      const { delivery } = deps ? await publishPost(input, workspaceId, deps) : await publishPost(input, workspaceId);
      out.push({ postId, ok: true, deliveryId: delivery.id });
    } catch (err) {
      const reason = err instanceof ApiError ? err.message : "publish failed";
      out.push({ postId, ok: false, reason: consent && reason === TIKTOK_CONSENT_REQUIRED ? TIKTOK_TICK_CONSENT : reason });
    }
  }
  return out;
}
