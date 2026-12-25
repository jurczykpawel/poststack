import { describe, it, expect, vi, afterEach } from "vitest";

// env validated at module import time — set before the dynamic import of ./gmail.
process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";
process.env.ENCRYPTION_KEY = "0".repeat(64);
process.env.APP_URL = "http://localhost:3000";
process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";

const { GmailProvider } = await import("./gmail");

describe("GmailProvider", () => {
  const p = new GmailProvider();

  it("canonicalizes gmail.com: strips dots + plus, unifies googlemail", () => {
    expect(p.canonicalizeAddress("J.a.N+promo@googlemail.com")).toBe("jan@gmail.com");
  });

  it("canonicalizes workspace domains conservatively: strips plus, keeps dots", () => {
    expect(p.canonicalizeAddress("Jan.Kowalski+x@firma.pl")).toBe("jan.kowalski@firma.pl");
  });

  it("buildRawMessage produces threaded RFC822 base64url", () => {
    const { raw } = p.buildRawMessage({
      to: "jan@firma.pl",
      subject: "Re: Hi",
      text: "hello",
      inReplyTo: "<abc@mail>",
      references: "<abc@mail>",
    });
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    expect(decoded).toContain("To: jan@firma.pl");
    expect(decoded).toContain("Subject: Re: Hi");
    expect(decoded).toContain("In-Reply-To: <abc@mail>");
    expect(decoded).toContain("References: <abc@mail>");
    expect(decoded).toContain("hello");
  });

  it("buildRawMessage RFC 2047-encodes a non-ASCII (Polish) subject so it isn't mojibake", () => {
    const { raw } = p.buildRawMessage({ to: "jan@firma.pl", subject: "Zażółć gęślą", text: "cześć" });
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    const b64 = Buffer.from("Zażółć gęślą", "utf8").toString("base64");
    expect(decoded).toContain(`Subject: =?UTF-8?B?${b64}?=`);
    expect(decoded).not.toContain("Subject: Zażółć gęślą");
  });

  it("buildRawMessage leaves a pure-ASCII subject unencoded", () => {
    const { raw } = p.buildRawMessage({ to: "jan@firma.pl", subject: "Re: Hello", text: "hi" });
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    expect(decoded).toContain("Subject: Re: Hello");
  });

  it("buildRawMessage omits threading headers for a fresh send", () => {
    const { raw } = p.buildRawMessage({ to: "jan@firma.pl", subject: "Hi", text: "hello" });
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    expect(decoded).not.toContain("In-Reply-To:");
    expect(decoded).not.toContain("References:");
  });

  it("stripCrlf prevents header injection in to address", () => {
    const { raw } = p.buildRawMessage({
      to: "jan@x.pl\r\nBcc: evil@attacker.com",
      subject: "Hi",
      text: "hello",
    });
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    expect(decoded).toContain("To: jan@x.pl Bcc: evil@attacker.com");
    expect(decoded).not.match(/^Bcc:/m);
  });

  it("stripCrlf prevents header injection in subject", () => {
    const { raw } = p.buildRawMessage({
      to: "jan@x.pl",
      subject: "Hi\r\nBcc: evil@attacker.com",
      text: "hello",
    });
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    // subject becomes encoded due to the space from CRLF stripping
    expect(decoded).not.match(/^Bcc:/m);
  });

  it("stripCrlf prevents header injection in inReplyTo", () => {
    const { raw } = p.buildRawMessage({
      to: "jan@x.pl",
      subject: "Re: Hi",
      text: "hello",
      inReplyTo: "<abc@mail>\r\nBcc: evil@attacker.com",
    });
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    expect(decoded).toContain("In-Reply-To: <abc@mail> Bcc: evil@attacker.com");
    expect(decoded).not.match(/^Bcc:/m);
  });

  it("requiresTokenRefresh is true", () => {
    expect(p.requiresTokenRefresh()).toBe(true);
  });

  it("parses a multipart messages.get payload into a NormalizedEmail", () => {
    const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64url");
    const msg = {
      id: "msg-1",
      threadId: "thread-1",
      internalDate: "1700000000000",
      payload: {
        mimeType: "multipart/alternative",
        headers: [
          { name: "From", value: '"Jan Kowalski" <jan@firma.pl>' },
          { name: "Subject", value: "Witaj" },
          { name: "Message-ID", value: "<real-msg-id@firma.pl>" },
        ],
        parts: [
          { mimeType: "text/plain", headers: [], body: { data: b64url("plain body") } },
          { mimeType: "text/html", headers: [], body: { data: b64url("<p>html body</p>") } },
        ],
      },
    };
    const email = p.parseMessage(msg);
    expect(email.messageId).toBe("<real-msg-id@firma.pl>");
    expect(email.threadId).toBe("thread-1");
    expect(email.fromEmail).toBe("jan@firma.pl");
    expect(email.fromName).toBe("Jan Kowalski");
    expect(email.subject).toBe("Witaj");
    expect(email.internalDate).toBe(1700000000000);
    expect(email.text).toBe("plain body");
  });

  it("parses an html-only payload, falling back to bodyToText", () => {
    const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64url");
    const msg = {
      id: "msg-2",
      threadId: "thread-2",
      internalDate: "1700000001000",
      payload: {
        mimeType: "text/html",
        headers: [
          { name: "From", value: "noname@example.com" },
          { name: "Subject", value: "HTML" },
        ],
        body: { data: b64url("<p>Hello <b>world</b></p>") },
      },
    };
    const email = p.parseMessage(msg);
    expect(email.fromEmail).toBe("noname@example.com");
    expect(email.fromName).toBeUndefined();
    expect(email.messageId).toBe("msg-2"); // no Message-ID header → falls back to Gmail id
    expect(email.text).toContain("Hello");
    expect(email.text).toContain("world");
  });

  describe("listNewMessages (stubbed Gmail API)", () => {
    afterEach(() => vi.unstubAllGlobals());
    const channel = (token_encrypted: string) => ({ id: "c", gmail_query: "label:Support", gmail_sync_cursor: null, token_encrypted, workspace_id: "w" });

    it("queries from a lookback before the cursor and follows nextPageToken", async () => {
      const { encryptTokens } = await import("@/lib/crypto");
      const urls: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string) => {
        urls.push(url);
        const first = !url.includes("pageToken");
        return new Response(JSON.stringify(first ? { messages: [{ id: "a" }], nextPageToken: "t2" } : { messages: [{ id: "b" }] }), { status: 200 });
      }));
      const cursor = String(1_700_000_000_000);
      const ids = await p.listNewMessages(channel(encryptTokens({ access_token: "at", refresh_token: "rt", expires_at: 9e9 })), cursor);
      expect(ids).toEqual(["a", "b"]);
      const q = decodeURIComponent(new URL(urls[0]).searchParams.get("q")!);
      expect(q).toBe(`label:Support after:${1_700_000_000 - 3 * 24 * 3600}`);
      expect(urls[1]).toContain("pageToken=t2");
    });

    it("lookback:false queries strictly after the cursor", async () => {
      const { encryptTokens } = await import("@/lib/crypto");
      const urls: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string) => { urls.push(url); return new Response(JSON.stringify({ messages: [] }), { status: 200 }); }));
      await p.listNewMessages(channel(encryptTokens({ access_token: "at", refresh_token: "rt", expires_at: 9e9 })), String(1_700_000_000_000), { lookback: false });
      expect(decodeURIComponent(new URL(urls[0]).searchParams.get("q")!)).toBe("label:Support after:1700000000");
    });

    it("opts.maxPages raises the page cap (ids-only listings)", async () => {
      const { encryptTokens } = await import("@/lib/crypto");
      let n = 0;
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(++n < 9 ? { messages: [{ id: `x${n}` }], nextPageToken: "more" } : { messages: [{ id: "last" }] }), { status: 200 })));
      const ids = await p.listNewMessages(channel(encryptTokens({ access_token: "at", refresh_token: "rt", expires_at: 9e9 })), String(1_700_000_000_000), { maxPages: 50 });
      expect(ids).toHaveLength(9);
    });

    it("warns when the page cap truncates the list", async () => {
      const { encryptTokens } = await import("@/lib/crypto");
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ messages: [{ id: "x" }], nextPageToken: "more" }), { status: 200 })));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await p.listNewMessages(channel(encryptTokens({ access_token: "at", refresh_token: "rt", expires_at: 9e9 })), String(1_700_000_000_000));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("truncated"));
      warn.mockRestore();
    });
  });
});

it("reports a rejected Gmail refresh grant without Google details", async () => {
  const { refreshGoogleToken } = await import("./google-oauth");
  const fetchImpl = vi.fn(async () => Response.json({ error: "invalid_grant", error_description: "private-body" }, { status: 400 }));
  await expect(refreshGoogleToken("rt", { clientId: "id", clientSecret: "secret" }, fetchImpl as typeof fetch))
    .rejects.toMatchObject({ name: "TokenInvalidError", message: "Gmail reconnect required" });
});
