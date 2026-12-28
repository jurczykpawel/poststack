import { describe, it, expect, afterEach, vi } from "vitest";
import { TokenInvalidError } from "./errors";
import { getProviderForPlatform } from "./index";
import { safeFetch } from "@/lib/media/ssrf";
afterEach(() => vi.unstubAllGlobals());
vi.mock("@/lib/media/ssrf", () => ({ safeFetch: vi.fn() }));

describe("Discord webhook", () => {
  it("identifies the channel during health checks", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "123", channel_id: "5", name: "News" })));
    expect(await getProviderForPlatform("discord").healthCheck({ accessToken: "123/privateSecret" }))
      .toMatchObject({ accountId: "5" });
  });
  const caption = "@everyone https://example.org".padEnd(2000);
  const send = (format = "text", kinds: string[] = [], text = caption) =>
    getProviderForPlatform("discord").publish({
      tokens: { accessToken: "123/privateSecret" }, accountId: "5",
      channelMetadata: { guildId: "4", channelId: "5" },
      request: { format, caption: text, media: [] }, mediaKinds: kinds,
      mediaUrls: kinds.map((_, i) => "https://example.org/" + i),
    });
  it("counts an emoji as one character at the 2000 limit", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "123", channel_id: "5" })));
    await expect(send("text", [], "x".repeat(1999) + "🎉")).resolves.toMatchObject({ providerHandle: "123" });
    await expect(send("text", [], "x".repeat(2000) + "🎉")).rejects.toThrow(/2000/);
  });
  it.each(["text", "image", "video", "carousel"])("delivers %s", async format => {
    const kinds = format === "carousel" ? Array.from({length:10}, (_,i)=>i%2?"video":"image") : format === "text" ? [] : [format];
    vi.mocked(safeFetch).mockImplementation(async url => new Response(String(url)));
    const post = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ id: "6", channel_id: "5" }));
    vi.stubGlobal("fetch", post);
    expect(await send(format, kinds)).toMatchObject({ providerHandle: "6", url: "https://discord.com/channels/4/5/6" });
    const [url, init] = post.mock.calls[0];
    expect(url).toBe("https://discord.com/api/webhooks/123/privateSecret?wait=true");
    expect(init.method).toBe("POST");
    const body = init.body;
    expect(JSON.parse(String(body instanceof FormData ? body.get("payload_json") : body))).toMatchObject({content:caption,allowed_mentions:{parse:[]}});
    for (const i of kinds.keys()) expect(await ((body as FormData).get("files["+i+"]") as File).text()).toBe("https://example.org/"+i);
  });
  it.each([401,404,10015,429,413,500,0,220001])("handles %i", async status => {
    const post = vi.fn(async () => {
      if (!status) throw Error("privateSecret");
      return Response.json({code:status,message:"privateSecret",retry_after:1.25},{status:status>599?400:status});
    });
    vi.stubGlobal("fetch",post);
    const err = await send().catch(e=>e);
    expect(String(err)).not.toContain("privateSecret");
    expect(post).toHaveBeenCalledTimes(1);
    if(status===429) expect(err).toMatchObject({phase:"pre_commit",retryAfterSeconds:2});
    else if(!status || status===500) expect(err).toMatchObject({phase:"commit_uncertain"});
    else if(status===413 || status===220001) expect(err.message).toMatch(status===413?/large/i:/text channel/i);
    else expect(err).toBeInstanceOf(TokenInvalidError);
  });
  it("rejects oversized content before posting", async ()=>{
    vi.stubGlobal("fetch",vi.fn());
    await expect(send("text",[],caption+"x")).rejects.toThrow(/2000/);
    vi.mocked(safeFetch).mockResolvedValue(new Response(new Uint8Array(20*1024*1024+1)));
    await expect(send("image",["image"])).rejects.toThrow(/20MB/);
    expect(fetch).not.toHaveBeenCalled();
  });
});
