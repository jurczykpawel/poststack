import { afterEach, describe, expect, it, vi } from "vitest";
import { threadsProvider as provider } from "./threads";
import type { PublishHandle } from "./types";
import { TokenInvalidError } from "./errors";

const tokens = { accessToken: "fixture" };
afterEach(() => vi.unstubAllGlobals());
// Container status examples and states: Meta's official Threads Postman collection,
// https://github.com/fbsamples/threads_api/blob/main/postman/threads-api.postman_collection.json
async function start(format = "video", count = 1) {
  return provider.publish({ tokens, accountId: "123", request: { format, media: [], caption: "hello" }, mediaUrls: Array.from({ length: count }, (_, i) => `https://cdn.example/${i}`), mediaKinds: Array.from({ length: count }, (_, i) => i % 2 ? "video" : "image") });
}
function fixture(status = "FINISHED") {
  let n = 0;
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes("threads_publish")) return Response.json({ id: "987" });
    if (init?.method === "POST") return Response.json({ id: String(++n) });
    return Response.json({ id: "1", status, ...(status === "ERROR" ? { error_message: "FAILED_DOWNLOADING_VIDEO" } : {}) });
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
async function poll(handle: PublishHandle, saved: string[] = []) {
  return provider.publishStatus!(tokens, handle, async value => { saved.push(value); handle.providerHandle = value; });
}
describe("Threads container workflow", () => {
  it("defers initialization until a durable processing handle exists", async () => {
    const fetcher = fixture();
    expect(await start()).toMatchObject({ processing: true });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("waits for single video readiness and publishes exactly once", async () => {
    const fetcher = fixture("IN_PROGRESS");
    const handle = await start();
    await poll(handle);
    expect(await poll(handle)).toMatchObject({ state: "accepted" });
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes("threads_publish"))).toHaveLength(0);
    fixture();
    expect(await poll(handle)).toMatchObject({ state: "published", postId: "987" });
    const noFetch = fixture();
    expect(await poll(handle)).toMatchObject({ state: "published", postId: "987" });
    expect(noFetch).not.toHaveBeenCalled();
  });
  it.each(["ERROR", "EXPIRED"])("fails terminal %s containers with a useful reason", async status => {
    fixture(status);
    const handle = await start();
    await poll(handle);
    expect(await poll(handle)).toMatchObject({ state: "failed", error: expect.stringContaining(status === "ERROR" ? "FAILED_DOWNLOADING_VIDEO" : "EXPIRED") });
  });
  it("creates mixed children in order and a parent only after children finish", async () => {
    const fetcher = fixture();
    const handle = await start("carousel", 2);
    await poll(handle);
    await poll(handle);
    expect(await poll(handle)).toMatchObject({ state: "published", postId: "987" });
    const bodies = fetcher.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => new URLSearchParams(init!.body as URLSearchParams));
    expect(bodies.map(b => b.get("media_type"))).toEqual(["IMAGE", "VIDEO", "CAROUSEL", null]);
    expect(bodies[0].get("is_carousel_item")).toBe("true");
    expect(bodies[1].get("video_url")).toBe("https://cdn.example/1");
    expect(bodies[2].get("children")).toBe("1,2");
  });
  it.each([1, 21])("rejects %s carousel media before creating containers", async count => {
    const fetcher = fixture();
    await expect(start("carousel", count)).rejects.toThrow("2–20");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("never repeats publish after a timeout, including when status remains FINISHED", async () => {
    fixture(); const handle = await start(); await poll(handle);
    const fetcher = fixture();
    fetcher.mockImplementation(async (url, init) => {
      if (init?.method === "POST") throw new Error("timeout");
      return Response.json({ status: "FINISHED" });
    });
    await expect(poll(handle)).rejects.toThrow("timeout");
    const retry = fixture();
    expect(await poll(handle)).toMatchObject({ state: "accepted" });
    expect(retry.mock.calls.every(([, init]) => !init?.method)).toBe(true);
    fixture("PUBLISHED");
    expect(await poll(handle)).toMatchObject({ state: "published" });
  });
  it("surfaces an expired token on container create and allows a clean retry", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: 190, message: "Session has expired" } }, { status: 400 })));
    const saved: string[] = [];
    const handle = await start();
    await expect(poll(handle, saved)).rejects.toBeInstanceOf(TokenInvalidError);
    expect(JSON.parse(handle.providerHandle).stage).toBe("ready");
    const retry = fixture();
    expect(await poll(handle)).toMatchObject({ state: "accepted" });
    expect(retry.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true);
  });
  it("reports a rejected create (code 100) as the real error, not an interruption", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: 100, message: "Invalid parameter" } }, { status: 400 })));
    const handle = await start();
    expect(await poll(handle)).toMatchObject({ state: "failed", error: expect.stringContaining("Invalid parameter") });
    expect(JSON.parse(handle.providerHandle).stage).toBe("ready");
  });
  it("keeps an upstream 5xx on create as uncertain", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 502 })));
    const handle = await start();
    await expect(poll(handle)).rejects.toThrow();
    fixture();
    expect(await poll(handle)).toMatchObject({ state: "failed", error: expect.stringContaining("interrupted") });
  });
  it("does not repeat a container create interrupted after its checkpoint", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("timeout")));
    const handle = await start();
    await expect(poll(handle)).rejects.toThrow("timeout");
    const retry = fixture();
    expect(await poll(handle)).toMatchObject({ state: "failed" });
    expect(retry).not.toHaveBeenCalled();
  });
});

it("waits for all children without creating a parent or new children", async () => {
  const fetcher = fixture("IN_PROGRESS");
  const handle = await start("carousel", 2);
  await poll(handle);
  await poll(handle);
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);
  const ready = fixture();
  await poll(handle);
  expect(ready.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  expect(new URLSearchParams(ready.mock.calls.find(([, init]) => init?.method === "POST")![1]!.body as URLSearchParams).get("media_type")).toBe("CAROUSEL");
});
it.each(["text", "image"])("checks readiness before publishing %s", async format => {
  const fetcher = fixture();
  const handle = await start(format, format === "text" ? 0 : 1);
  await poll(handle);
  expect(fetcher.mock.calls.some(([url]) => String(url).includes("threads_publish"))).toBe(false);
  expect(await poll(handle)).toMatchObject({ state: "published" });
});
it("publishes the documented maximum of twenty mixed children", async () => {
  const fetcher = fixture();
  const handle = await start("carousel", 20);
  await poll(handle);
  expect(await poll(handle)).toMatchObject({ state: "published" });
  const bodies = fetcher.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => new URLSearchParams(init!.body as URLSearchParams));
  expect(bodies.filter(body => body.get("is_carousel_item") === "true")).toHaveLength(20);
  expect(bodies.find(body => body.get("media_type") === "CAROUSEL")!.get("children")!.split(",")).toHaveLength(20);
});
it("does not mutate if the durable checkpoint could not be saved", async () => {
  const fetcher = fixture(); const handle = await start();
  await expect(provider.publishStatus!(tokens, handle, async () => { throw new Error("checkpoint unavailable"); })).rejects.toThrow("checkpoint unavailable");
  expect(fetcher).not.toHaveBeenCalled();
});
it("does not publish when another poll has claimed finalization", async () => {
  fixture(); const handle = await start(); await poll(handle);
  const fetcher = fixture();
  await expect(provider.publishStatus!(tokens, handle, async () => { throw new Error("checkpoint changed"); })).rejects.toThrow("checkpoint changed");
  expect(fetcher.mock.calls.every(([, init]) => !init?.method)).toBe(true);
});

describe("Threads final publish step", () => {
  async function refusedPublish(answer: Response) {
    fixture(); const handle = await start(); await poll(handle);
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => init?.method === "POST" ? answer.clone() : Response.json({ status: "FINISHED" })));
    return { handle, error: await poll(handle).catch((err: unknown) => err) };
  }
  const publishes = (fetcher: ReturnType<typeof fixture>) => fetcher.mock.calls.filter(([url]) => String(url).includes("threads_publish"));

  it("runs again after a rate limit, once the wait has passed", async () => {
    const { handle, error } = await refusedPublish(Response.json({ error: { code: 4, message: "limit" } }, { status: 429, headers: { "retry-after": "120" } }));
    expect(error).toMatchObject({ kind: "rate_limited", retryAfterSeconds: 120 });
    const retry = fixture();
    expect(await poll(handle)).toMatchObject({ state: "published", postId: "987" });
    expect(publishes(retry)).toHaveLength(1);
  });
  it("runs again after the account was reconnected", async () => {
    const { handle, error } = await refusedPublish(Response.json({ error: { code: 190, message: "expired" } }, { status: 400 }));
    expect(error).toBeInstanceOf(TokenInvalidError);
    fixture();
    expect(await poll(handle)).toMatchObject({ state: "published" });
  });
  it("does not run again after a server error, even one that names a wait", async () => {
    const { handle } = await refusedPublish(new Response("", { status: 503, headers: { "retry-after": "120" } }));
    const retry = fixture();
    expect(await poll(handle)).toMatchObject({ state: "accepted" });
    expect(publishes(retry)).toHaveLength(0);
  });
});

describe("Threads post link", () => {
  // Shape measured on a live account 2026-12: reading the post by id answered 403, the account's list worked.
  async function publishWith(list: () => Response) {
    const handle = await start();
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("me/threads?")) return list();
      if (String(url).includes("threads_publish")) return Response.json({ id: "987" });
      return Response.json(init?.method === "POST" ? { id: "1" } : { status: "FINISHED" });
    });
    vi.stubGlobal("fetch", fetcher);
    await poll(handle);
    return { result: await poll(handle), fetcher };
  }
  it("returns the permalink of the new post", async () => {
    const { result } = await publishWith(() => Response.json({ data: [{ id: "986", permalink: "https://www.threads.com/@a/post/old" }, { id: "987", permalink: "https://www.threads.com/@a/post/new" }] }));
    expect(result).toMatchObject({ state: "published", postId: "987", url: "https://www.threads.com/@a/post/new" });
  });
  it.each([
    ["a refusal", () => Response.json({ error: { code: 10 } }, { status: 403 })],
    ["a lost connection", () => { throw new Error("socket"); }],
  ])("stays published without a link after %s", async (_name, list) => {
    const { result, fetcher } = await publishWith(list);
    expect(result).toMatchObject({ state: "published", postId: "987" });
    expect(result).not.toHaveProperty("url", expect.any(String));
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes("threads_publish"))).toHaveLength(1);
  });
});

describe("Threads status answer without a status", () => {
  it.each([["no status", {}], ["an unknown status", { status: "SOMETHING_NEW" }]])(
    "after a lost publish answer, %s is checked again and publish is sent once", async (_what, answer) => {
      fixture(); const handle = await start(); await poll(handle);
      let status: Record<string, unknown> = { status: "FINISHED" };
      const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).includes("threads_publish")) throw new Error("lost");
        return init?.method ? Response.json({ id: "1" }) : Response.json(status);
      });
      vi.stubGlobal("fetch", fetcher);
      await expect(poll(handle)).rejects.toThrow("lost");
      status = answer;
      expect(await poll(handle)).toMatchObject({ state: "accepted" });
      status = { status: "PUBLISHED" };
      expect(await poll(handle)).toMatchObject({ state: "published" });
      expect(fetcher.mock.calls.filter(([url]) => String(url).includes("threads_publish"))).toHaveLength(1);
    });

  it("after a lost publish answer, a refused status check leaves the post unconfirmed", async () => {
    fixture(); const handle = await start(); await poll(handle);
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("threads_publish")) throw new Error("lost");
      return Response.json({ status: "FINISHED" });
    }));
    await expect(poll(handle)).rejects.toThrow("lost");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { message: "no access" } }, { status: 403 })));
    await expect(poll(handle)).rejects.toMatchObject({ kind: "transient", phase: "commit_uncertain" });
  });

  it("before publishing, a missing status is checked again", async () => {
    fixture(); const handle = await start(); await poll(handle);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
    expect(await poll(handle)).toMatchObject({ state: "accepted" });
    fixture();
    expect(await poll(handle)).toMatchObject({ state: "published" });
  });
});
