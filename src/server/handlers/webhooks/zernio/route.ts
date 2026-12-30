import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { channels, outboundDeliveries } from "@/db/schema";
import { viaZernio } from "@/lib/channels/capabilities";
import { decryptChannelToken } from "@/lib/channels/tokens";
import { decryptString } from "@/lib/crypto";
import { db } from "@/lib/db";
import { logEvent, markEventStatus } from "@/lib/idempotency";
import { toTokenSet } from "@/lib/providers/token-codec";
import { zernioComment } from "@/lib/providers/zernio";
import { addJob } from "@/lib/queue/client";
import { loggable } from "@/lib/redact";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_AGE_SECONDS = 300;

const author = z.object({ id: z.string().nullish(), name: z.string().nullish(), username: z.string().nullish(), isOwner: z.boolean().optional() });
const comment = z.object({ id: z.string(), message: z.string().optional(), parentId: z.string().nullish(), from: author.optional(), createdTime: z.string().optional() });
const eventSchema = z.object({
  type: z.literal("comment.received"),
  dataTruncated: z.boolean().optional(),
  data: z.object({
    object: comment,
    post: z.object({ id: z.string().nullish(), platformPostId: z.string().nullish(), content: z.string().nullish(), permalink: z.string().nullish() }),
  }),
});

/** Standard Webhooks: HMAC over `{id}.{timestamp}.{raw body}`, within five minutes. */
function signedWith(secret: string, headers: Headers, raw: string): boolean {
  const id = headers.get("webhook-id"), timestamp = headers.get("webhook-timestamp") ?? "";
  if (!id || !/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) return false;
  const key = secret.startsWith("whsec_") ? Buffer.from(secret.slice(6), "base64") : secret;
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${raw}`).digest();
  return (headers.get("webhook-signature") ?? "").split(" ").some((part) => {
    const received = Buffer.from(part.startsWith("v1,") ? part.slice(3) : "", "base64");
    return received.length === expected.length && timingSafeEqual(received, expected);
  });
}

/**
 * Comments on TikTok, delivered by Zernio. Anything we will never act on answers 200 (Zernio turns a
 * failing webhook off); a failure on our side answers 500 so it is delivered again.
 */
export async function POST(request: Request): Promise<Response> {
  const answer = (status: number) => new Response(status === 200 ? "ok" : "error", { status });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return answer(200);
  const raw = await request.text().catch(() => "");
  if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return answer(200);
  let event;
  try {
    event = eventSchema.parse(JSON.parse(raw));
  } catch {
    return answer(200);
  }
  const { object, post } = event.data;
  const accountId = object.id.split(":")[0]!;

  try {
    const candidates = (await db.query.channels.findMany({
      where: and(eq(channels.platform, "tiktok"), eq(channels.platform_id, accountId), ne(channels.status, "disabled")),
      columns: { id: true, workspace_id: true, platform: true, platform_id: true, token_encrypted: true, webhook_secret: true, metadata: true },
    })).filter((c) => viaZernio(c.metadata));
    if (!candidates.length) return answer(200);
    const channel = candidates.find((c) => {
      try {
        return signedWith(decryptString(c.webhook_secret), request.headers, raw);
      } catch {
        return false; // never subscribed: no secret to check against
      }
    });
    if (!channel) return answer(401);

    let { message, from, parentId } = object;
    if (event.dataTruncated) {
      const tokens = toTokenSet(decryptChannelToken(channel.token_encrypted, [`ws:${channel.workspace_id}`, "channels.token_encrypted", "tiktok", accountId]));
      const full = await zernioComment(tokens, object.id);
      if (!full) throw new Error("Shortened comment is not listed yet"); // 500: delivered again later
      ({ message, from, parentId } = comment.partial().parse(full));
    }

    const eventKey = `zernio-${channel.id}-${object.id}`;
    await logEvent({
      event_key: eventKey, event_type: "comment", platform: "tiktok", object: "zernio", channel_id: channel.id,
      sender_id: from?.id ?? undefined, recipient_id: accountId, platform_message_id: object.id, raw: JSON.parse(raw),
    });

    // Never answer the account itself: the flag, its TikTok user id, or a reply we are sending.
    const own = from?.isOwner || (!!from?.id && from.id === (channel.metadata as { tiktokUserId?: string }).tiktokUserId)
      || !!(await db.query.outboundDeliveries.findFirst({
        columns: { delivery_key: true },
        where: and(eq(outboundDeliveries.channel_id, channel.id), or(
          eq(outboundDeliveries.platform_message_id, object.id),
          // It can come back before the send is recorded as done: the same text, under the comment we
          // answered or (an answer to a reply hangs under the thread's first comment) the same video.
          and(sql`${outboundDeliveries.payload}->>'text' = ${message ?? null}`, or(
            sql`${outboundDeliveries.payload}->>'commentId' = ${parentId ?? null}`,
            parentId ? and(eq(outboundDeliveries.status, "sending"), sql`split_part(${outboundDeliveries.payload}->>'commentId', ':', 2) = ${object.id.split(":")[1] ?? null}`) : undefined,
          )),
        )),
      }));
    if (own) {
      await markEventStatus(eventKey, "ignored");
      return answer(200);
    }

    const postId = post.id ?? post.platformPostId ?? undefined;
    await addJob("incoming-comment", {
      platform: "tiktok", channelId: channel.id, pageId: accountId, eventKey, commentId: object.id,
      postId, postAlias: post.platformPostId ?? undefined, postTitle: post.content ?? undefined, postUrl: post.permalink ?? undefined,
      senderId: from?.id ?? undefined, senderName: from?.name || from?.username || undefined, text: message,
      timestamp: object.createdTime ? Math.floor(Date.parse(object.createdTime) / 1000) : undefined,
    }, { jobKey: eventKey });
    return answer(200);
  } catch (err) {
    console.error("[zernio webhook] failed:", loggable(err));
    return answer(500);
  }
}
