// Offline HTTP boundaries for the e2e server (TikTok suite + LinkedIn Company Pages picker).
import { readFileSync } from "node:fs";
const video = readFileSync("e2e/fixtures/tiktok-preview.mp4");
const liPages = JSON.parse(readFileSync("tests/fixtures/provider-docs/linkedin-pages.json", "utf8"));
const ttDocs = JSON.parse(readFileSync("tests/fixtures/provider-docs/tiktok.json", "utf8"));
const zernio = JSON.parse(readFileSync("tests/fixtures/provider-docs/zernio.json", "utf8"));
const bunTestModule = "bun:test";
const { mock } = await import(bunTestModule);
const mediaHttp = await import("../../src/lib/media/ssrf");
mock.module("../../src/lib/media/ssrf", () => ({
  ...mediaHttp,
  safeFetch: async (url: string) => {
    if (url === "https://cdn.example.test/compose.png") return new Response(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64"), { headers: { "content-type": "image/png" } });
    if (url !== "https://cdn.example.test/tt3.mp4") throw new Error("Unconfigured media fixture");
    return new Response(video, { headers: { "content-type": "video/mp4" } });
  },
}));
const nativeFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname === "open.tiktokapis.com" && url.pathname === "/v2/user/info/") {
    const token = new Headers(init?.headers).get("authorization");
    return token === "Bearer expired-access" ? Response.json(ttDocs.userInfo.tokenInvalid.body, { status: 401 })
      : Response.json({ data: { user: { open_id: "manual-tiktok-e2e", display_name: "Pasted TikTok Creator" } }, error: { code: "ok" } });
  }
  if (url.href === "https://open.tiktokapis.com/v2/oauth/token/") {
    const body = new URLSearchParams(String(init?.body));
    return body.get("client_secret") === "invalid-secret" ? Response.json({ error: "invalid_client" }, { status: 400 }) : Response.json(ttDocs.refresh.ok);
  }
  if (url.href === "https://open.tiktokapis.com/v2/post/publish/creator_info/query/") {
    const token = new Headers(init?.headers).get("Authorization") ?? "";
    if (token.includes("cannot-post")) return Response.json({ error: { code: "spam_risk_too_many_posts" } });
    if (token.includes("info-error")) return Response.json({}, { status: 503 });
    return Response.json({ data: {
      creator_nickname: token.includes("public-demo") ? "Demo Creator" : "TT3 Creator", creator_avatar_url: "",
      privacy_level_options: ["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "SELF_ONLY"],
      comment_disabled: true, duet_disabled: false, stitch_disabled: true, max_video_post_duration_sec: 60,
    }, error: { code: "ok" } });
  }
  if (url.origin === "https://api.zernio.com") {
    if (new Headers(init?.headers).get("authorization") !== "Bearer e2e-zernio-key") return Response.json(zernio.badKey, { status: 401 });
    if (url.pathname === "/v2/accounts") return Response.json({ data: [{ ...zernio.account, displayName: "Zernio Creator" }], pagination: { nextCursor: null, hasMore: false } });
    if (url.pathname.endsWith("/publishing-limits")) return Response.json(zernio.limits);
    if (url.pathname === "/v2/webhooks") return init?.method === "POST" ? Response.json({ ...zernio.webhook, secret: "whsec_ZTJlLXplcm5pby1zZWNyZXQ=" }, { status: 201 })
      : Response.json({ data: [], pagination: { nextCursor: null, hasMore: false } });
    if (url.pathname.endsWith("/replies")) return Response.json(zernio.commentReply, { status: 201 });
  }
  if (url.href === "https://www.linkedin.com/oauth/v2/accessToken") return Response.json({ access_token: "e2e-linkedin-token", expires_in: 5184000 });
  if (url.href === "https://api.linkedin.com/v2/userinfo") return Response.json({ sub: "e2e-li-member", name: "E2E LinkedIn Member" });
  if (url.hostname === "api.linkedin.com" && url.pathname === "/rest/organizationAcls") return Response.json(liPages.organizationAcls.body);
  const org = url.hostname === "api.linkedin.com" ? /^\/rest\/organizations\/(\d+)$/.exec(url.pathname)?.[1] : undefined;
  if (org && liPages.organizations[org]) return Response.json(liPages.organizations[org].body);
  // The seller's license endpoints are answered by the preloaded license-seller.ts.
  if (url.hostname === "sellf.techskills.academy" || url.hostname === "127.0.0.1" || url.hostname === "localhost") return nativeFetch(input, init);
  throw new Error("Unconfigured HTTP fixture");
}) as typeof fetch;
const { run } = await import("graphile-worker");
let mediaRunner: ReturnType<typeof run> | undefined;
const queue = await import("../../src/lib/queue/client");
const addJobTx = queue.addJobTx;
const addJob = queue.addJob;
let commentRunner: ReturnType<typeof run> | undefined;
mock.module("../../src/lib/queue/client", () => ({ ...queue,
  addJob: async (...args: Parameters<typeof addJob>) => {
    if (args[0] === "incoming-comment") {
      commentRunner ??= run({ connectionString: process.env.DATABASE_URL, concurrency: 1, taskList: {
        "incoming-comment": (p, h) => processIncomingComment(p as Parameters<typeof processIncomingComment>[0], h),
        "outgoing-comment": (p, h) => processOutgoingComment(p as Parameters<typeof processOutgoingComment>[0], h),
      } });
      await commentRunner;
    }
    return addJob(...args);
  },
  addJobTx: async (...args: Parameters<typeof addJobTx>) => {
    if (args[1] === "media-ingest") {
      mediaRunner ??= run({ connectionString: process.env.DATABASE_URL, concurrency: 1,
        taskList: { "media-ingest": p => processMediaIngest(p as { id: string; workspaceId: string }) },
      });
      await mediaRunner;
    }
    return addJobTx(...args);
  },
}));
const { processMediaIngest } = await import("../../src/lib/media/async-ingest");
const { processIncomingComment } = await import("../../src/lib/workers/incoming-comment-worker");
const { processOutgoingComment } = await import("../../src/lib/workers/outgoing-comment-worker");
await import("../../src/server/index");
