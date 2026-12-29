import { processInsightsSync } from "@/lib/workers/insights-worker";
import { processMediaIngest } from "@/lib/media/async-ingest";
import type { JobHelpers, Task, TaskList } from "graphile-worker";
import { approvalIdFromDelivery, recordPendingApprovalFailure } from "@/lib/approvals/delivery";
import { processIncomingMessage } from "@/lib/workers/incoming-message-worker";
import { processIncomingComment } from "@/lib/workers/incoming-comment-worker";
import { processIncomingReaction } from "@/lib/workers/incoming-reaction-worker";
import { processIncomingPostReaction } from "@/lib/workers/incoming-post-reaction-worker";
import { processOutgoingMessage } from "@/lib/workers/outgoing-message-worker";
import { processOutgoingComment } from "@/lib/workers/outgoing-comment-worker";
import { processOutgoingFirstComment } from "@/lib/workers/outgoing-first-comment-worker";
import { processPublishStory } from "@/lib/workers/publish-story-worker";
import { processIncomingEcho } from "@/lib/workers/incoming-echo-worker";
import { processIncomingReceipt } from "@/lib/workers/incoming-receipt-worker";
import { processOutgoingPrivateReply } from "@/lib/workers/outgoing-private-reply-worker";
import { processFollowGate } from "@/lib/workers/follow-gate-worker";
import { processTokenRefresh } from "@/lib/workers/token-refresh-worker";
import { processSequenceStep } from "@/lib/workers/sequence-step-worker";
import { drainChannel } from "@/lib/channels/drain";
import { resumeChannelEnrollments } from "@/lib/sequences/resume";
import { processPublish } from "@/lib/deliveries/publish-worker";
import { processCollaboratorInvites } from "@/lib/deliveries/collaborators";
import { processEventDispatch, processWebhookDelivery } from "@/lib/webhooks/dispatch";
import { processAiDraft } from "@/lib/workers/ai-draft-worker";
import type { TaskPayloadMap } from "./types";

function approvalTask<P extends { channelId: string; idempotencyKey?: string }>(
  task: (payload: P, helpers: JobHelpers) => Promise<void>,
): Task {
  return async (raw, helpers) => {
    const payload = raw as P;
    try {
      await task(payload, helpers);
    } catch (error) {
      const key = payload?.idempotencyKey;
      const approvalId = key && approvalIdFromDelivery(key);
      if (approvalId && helpers.job.attempts >= helpers.job.max_attempts) {
        await recordPendingApprovalFailure(approvalId, key, payload.channelId, error);
      }
      throw error;
    }
  };
}

/**
 * The graphile-worker task registry. Each task identifier maps to its handler;
 * the payload is cast from `unknown` to its typed shape at this boundary.
 */
export function createTaskList(): TaskList {
  return {
    "insights-sync": p => processInsightsSync(p as TaskPayloadMap["insights-sync"]),
    "media-ingest": p => processMediaIngest(p as TaskPayloadMap["media-ingest"]),
    "incoming-message": (p, h) =>
      processIncomingMessage(p as TaskPayloadMap["incoming-message"], h),
    "incoming-comment": (p, h) =>
      processIncomingComment(p as TaskPayloadMap["incoming-comment"], h),
    "incoming-reaction": (p, h) =>
      processIncomingReaction(p as TaskPayloadMap["incoming-reaction"], h),
    "incoming-post-reaction": (p, h) =>
      processIncomingPostReaction(p as TaskPayloadMap["incoming-post-reaction"], h),
    "outgoing-message": approvalTask(processOutgoingMessage),
    "outgoing-comment": approvalTask(processOutgoingComment),
    "outgoing-first-comment": (p, h) =>
      processOutgoingFirstComment(p as TaskPayloadMap["outgoing-first-comment"], h),
    "publish-story": (p, h) =>
      processPublishStory(p as TaskPayloadMap["publish-story"], h),
    "collaborator-invites": (p, h) =>
      processCollaboratorInvites(p as TaskPayloadMap["collaborator-invites"], h),
    "incoming-echo": (p, h) =>
      processIncomingEcho(p as TaskPayloadMap["incoming-echo"], h),
    "incoming-receipt": (p, h) =>
      processIncomingReceipt(p as TaskPayloadMap["incoming-receipt"], h),
    "outgoing-private-reply": approvalTask(processOutgoingPrivateReply),
    "follow-gate": (p, h) =>
      processFollowGate(p as TaskPayloadMap["follow-gate"], h),
    "token-refresh": (p, h) =>
      processTokenRefresh(p as TaskPayloadMap["token-refresh"], h),
    "sequence-step": (p, h) =>
      processSequenceStep(p as TaskPayloadMap["sequence-step"], h),
    "drain-channel": (p) =>
      drainChannel((p as TaskPayloadMap["drain-channel"]).channelId).then(() => undefined),
    "resume-channel-enrollments": (p) =>
      resumeChannelEnrollments((p as TaskPayloadMap["resume-channel-enrollments"]).channelId).then(() => undefined),
    publish: (p, h) => processPublish(p as TaskPayloadMap["publish"], h),
    "event-dispatch": (p, h) =>
      processEventDispatch(p as TaskPayloadMap["event-dispatch"], h),
    "webhook-delivery": (p, h) =>
      processWebhookDelivery(p as TaskPayloadMap["webhook-delivery"], h),
    "ai-draft": (p, h) => processAiDraft(p as TaskPayloadMap["ai-draft"], h),
  };
}
