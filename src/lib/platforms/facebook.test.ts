import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";

// facebook.ts transitively loads `@/lib/env` (validated at import); set required vars first.
let FacebookProvider: typeof import("./facebook").FacebookProvider;

const calls: Array<{ url: string; init?: RequestInit }> = [];
const realFetch = globalThis.fetch;

beforeAll(async () => {
  process.env.DATABASE_URL = "postgres://localhost/x";
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  process.env.APP_URL = "http://localhost:3000";
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.META_APP_ID = "111";
  process.env.META_APP_SECRET = "sec";
  ({ FacebookProvider } = await import("./facebook"));
});

beforeEach(() => {
  calls.length = 0;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ message_id: "m1" }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe("FacebookProvider.sendMessage messaging window", () => {
  const send = (call: { init?: RequestInit }) => JSON.parse(call.init!.body as string);

  it("defaults to messaging_type RESPONSE (within the 24h window)", async () => {
    const fb = new FacebookProvider();
    await fb.sendMessage({ access_token: "tok" }, "PSID-1", { text: "hi" });
    const body = send(calls.find((c) => c.url.includes("/me/messages"))!);
    expect(body.messaging_type).toBe("RESPONSE");
    expect(body.tag).toBeUndefined();
  });

  it("uses MESSAGE_TAG + HUMAN_AGENT when the tag is requested (past the 24h window)", async () => {
    const fb = new FacebookProvider();
    await fb.sendMessage({ access_token: "tok" }, "PSID-1", { text: "late reply" }, { messagingTag: "HUMAN_AGENT" });
    const body = send(calls.find((c) => c.url.includes("/me/messages"))!);
    expect(body.messaging_type).toBe("MESSAGE_TAG");
    expect(body.tag).toBe("HUMAN_AGENT");
  });
});

describe("FacebookProvider.getUserProfile", () => {
  it("resolves name + avatar for a PSID via the page token", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calls.push({ url: String(input) });
      return new Response(JSON.stringify({ name: "Jan Kowalski", profile_pic: "https://x/p.jpg" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const fb = new FacebookProvider();
    const p = await fb.getUserProfile({ access_token: "pagetok" }, "PSID-9");
    expect(p).toEqual({ name: "Jan Kowalski", profilePicture: "https://x/p.jpg" });
    expect(calls[0].url).toContain("/PSID-9?fields=name,profile_pic");
    expect(calls[0].url).toContain("access_token=pagetok");
  });

  it("returns null (best-effort) on a non-200 — never throws", async () => {
    globalThis.fetch = vi.fn(async () => new Response("nope", { status: 400 })) as typeof fetch;
    const fb = new FacebookProvider();
    expect(await fb.getUserProfile({ access_token: "t" }, "PSID-X")).toBeNull();
  });
});

describe("FacebookProvider.getPostText", () => {
  it("resolves a Page post id to its message text (ADCTX2)", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calls.push({ url: String(input) });
      return new Response(JSON.stringify({ id: "PAGE_POST-1", message: "We shipped a new feature today!" }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const fb = new FacebookProvider();
    const text = await fb.getPostText({ access_token: "pagetok" }, "PAGE_POST-1");
    expect(text).toBe("We shipped a new feature today!");
    expect(calls[0].url).toContain("/PAGE_POST-1?fields=message");
    expect(calls[0].url).toContain("access_token=pagetok");
  });

  it("returns null when the API omits a message (e.g. an image-only post)", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ id: "PAGE_POST-2" }), { status: 200, headers: { "content-type": "application/json" } }),
    ) as typeof fetch;
    const fb = new FacebookProvider();
    expect(await fb.getPostText({ access_token: "t" }, "PAGE_POST-2")).toBeNull();
  });

  it("throws on a non-ok response (caller decides best-effort handling)", async () => {
    globalThis.fetch = vi.fn(async () => new Response("nope", { status: 400 })) as typeof fetch;
    const fb = new FacebookProvider();
    await expect(fb.getPostText({ access_token: "t" }, "PAGE_POST-3")).rejects.toThrow();
  });
});

describe("FacebookProvider.sendPrivateReply", () => {
  it("returns the message id so the echo of our DM can be deduped", async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ recipient_id: "u1", message_id: "m_PR123" }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    const fb = new FacebookProvider();
    const r = await fb.sendPrivateReply({ access_token: "t" }, "COMMENT-1", { text: "hi" });
    expect(r).toEqual({ platformMessageId: "m_PR123" });
  });
});

describe("FacebookProvider.getPostPreview (POSTPREVIEW1)", () => {
  // Recorded shape of GET /{page-post-id}?fields=message,full_picture,permalink_url,created_time.
  const recorded = {
    message: "Nowy odcinek już jest 🎬",
    full_picture: "https://scontent-waw2-1.xx.fbcdn.net/v/t39.30808-6/465_n.jpg?stp=dst-jpg_s720x720&_nc_cat=1&oh=00_AYA&oe=6730A1B2",
    permalink_url: "https://www.facebook.com/122100000000000001/posts/pfbid02abc",
    created_time: "2026-10-30T08:15:00+0000",
    id: "122100000000000001_122111111111111111",
  };

  it("maps the Graph fields to text, picture, permalink and date", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calls.push({ url: String(input) });
      return new Response(JSON.stringify(recorded), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const preview = await new FacebookProvider().getPostPreview!({ access_token: "pagetok" }, recorded.id);
    expect(preview).toEqual({
      text: recorded.message, imageUrl: recorded.full_picture, url: recorded.permalink_url, postedAt: new Date("2026-10-30T08:15:00Z"),
    });
    expect(calls[0].url).toContain("fields=message%2Cfull_picture%2Cpermalink_url%2Ccreated_time");
  });

  it("returns nulls for a post without text or picture, and throws on an API error", async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ id: "x" }), { status: 200 })) as typeof fetch;
    expect(await new FacebookProvider().getPostPreview!({ access_token: "t" }, "x")).toEqual({ text: null, imageUrl: null, url: null, postedAt: null });
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ error: { code: 100, message: "Unsupported get request" } }), { status: 400 })) as typeof fetch;
    await expect(new FacebookProvider().getPostPreview!({ access_token: "t" }, "x")).rejects.toThrow();
  });
});

describe("FacebookProvider username on connect", () => {
  const debugPage = () => Response.json({ data: { app_id: "111", is_valid: true, type: "PAGE", profile_id: "P1" } });
  const debugUser = () => Response.json({ data: { app_id: "111", is_valid: true, type: "USER", scopes: ["pages_show_list"] } });

  it("stores the page username on the single-page (page token) path", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/debug_token")) return debugPage();
      if (url.includes("/me?")) return Response.json({ id: "P1", name: "Page One", username: "flowgrammer.ai" });
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;
    const accounts = await new FacebookProvider().connectWithToken("PAGE_TOKEN");
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ platformId: "P1", displayName: "Page One", username: "flowgrammer.ai" });
  });

  it("stores each page username on the managed-pages path", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/debug_token")) return debugUser();
      if (url.includes("/me/accounts")) {
        return Response.json({
          data: [
            { id: "P1", name: "Page One", access_token: "PT1", username: "flowgrammer.ai" },
            { id: "P2", name: "Page Two", access_token: "PT2", username: "second.page" },
          ],
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;
    const accounts = await new FacebookProvider().connectWithToken("SYSUSER_TOKEN");
    expect(accounts).toHaveLength(2);
    expect(accounts[0].username).toBe("flowgrammer.ai");
    expect(accounts[1].username).toBe("second.page");
  });

  it("leaves username undefined when the page has no username", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/debug_token")) return debugUser();
      if (url.includes("/me/accounts")) {
        return Response.json({ data: [{ id: "P1", name: "Page One", access_token: "PT1" }] });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;
    const accounts = await new FacebookProvider().connectWithToken("SYSUSER_TOKEN");
    expect(accounts).toHaveLength(1);
    expect(accounts[0].username).toBeUndefined();
  });
});
