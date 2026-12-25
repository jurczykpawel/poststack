import { describe, it, expect, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { assertSafeUrl, pinnedConnect, safeFetch, SsrfError, type Connector } from "./safe-fetch";
const PUBLIC = new Set(["public"] as const);
const WITH_PRIVATE = new Set(["public", "loopback", "private", "cgnat"] as const);
const LOOPBACK = new Set(["loopback"] as const);
const r = (ips: string[]) => async () => ips;

/** Spin up a localhost http server for the test; returns its url + a close fn. */
async function withServer(
  handler: http.RequestListener,
  fn: (url: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}/`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("assertSafeUrl", () => {
  it("allows a public host (returns pinned public IP + hostname)", async () => {
    const out = await assertSafeUrl("https://hook.example.com/x", { allow: PUBLIC, resolve: r(["8.8.8.8"]) });
    expect(out).toEqual({ hostname: "hook.example.com", pinnedIp: "8.8.8.8" });
  });
  it("rejects non-http(s)", async () => {
    await expect(assertSafeUrl("ftp://x/y", { allow: PUBLIC, resolve: r(["8.8.8.8"]) })).rejects.toBeInstanceOf(SsrfError);
  });
  it("rejects when resolution returns nothing (fail-closed)", async () => {
    await expect(assertSafeUrl("https://x/y", { allow: PUBLIC, resolve: r([]) })).rejects.toBeInstanceOf(SsrfError);
  });
  it("blocks private by default policy", async () => {
    await expect(assertSafeUrl("https://x/y", { allow: PUBLIC, resolve: r(["10.0.0.5"]) })).rejects.toBeInstanceOf(SsrfError);
  });
  it("allows private under the with-private policy", async () => {
    const out = await assertSafeUrl("https://n8n.internal/y", { allow: WITH_PRIVATE, resolve: r(["192.168.1.9"]) });
    expect(out.pinnedIp).toBe("192.168.1.9");
  });
  it("ALWAYS blocks metadata/link-local even under with-private policy", async () => {
    await expect(assertSafeUrl("https://x/y", { allow: WITH_PRIVATE, resolve: r(["169.254.169.254"]) })).rejects.toBeInstanceOf(SsrfError);
  });
  it("rejects if ANY resolved IP violates (mixed public+private)", async () => {
    await expect(assertSafeUrl("https://x/y", { allow: PUBLIC, resolve: r(["8.8.8.8", "10.0.0.1"]) })).rejects.toBeInstanceOf(SsrfError);
  });
  it("normalizes obfuscated literals via the resolver (getaddrinfo returns canonical)", async () => {
    // resolver returns what getaddrinfo would for 0x7f000001 → 127.0.0.1 → loopback → blocked under PUBLIC
    await expect(assertSafeUrl("http://0x7f000001/y", { allow: PUBLIC, resolve: r(["127.0.0.1"]) })).rejects.toBeInstanceOf(SsrfError);
  });
});

describe("safeFetch", () => {
  it("safeFetch passes the validated pinned IP + hostname to the connector", async () => {
    let seen: { pinnedIp: string; hostname: string } | null = null;
    const connect = async (a: { pinnedIp: string; hostname: string }) => {
      seen = { pinnedIp: a.pinnedIp, hostname: a.hostname };
      return new Response("ok", { status: 200 });
    };
    const res = await safeFetch(
      "https://hook.example.com/x",
      { method: "POST", body: "{}" },
      { allow: PUBLIC, resolve: async () => ["8.8.8.8"], connect },
    );
    expect(res.status).toBe(200);
    expect(seen).toEqual({ pinnedIp: "8.8.8.8", hostname: "hook.example.com" });
  });

  it("safeFetch refuses before connecting when policy is violated", async () => {
    let called = false;
    const connect = async () => {
      called = true;
      return new Response("");
    };
    await expect(
      safeFetch("https://x/y", {}, { allow: PUBLIC, resolve: async () => ["10.0.0.1"], connect }),
    ).rejects.toBeInstanceOf(SsrfError);
    expect(called).toBe(false);
  });

  // Integration-style: exercises the REAL default pinnedConnect against a public https host.
  // Gated behind network egress — if the runner forbids egress, the connection-level error is
  // tolerated (the Step-0 spike covered the real pinned path deterministically).
  it("real safeFetch reaches a public https host (network-gated)", async () => {
    let res: Response;
    try {
      res = await safeFetch("https://example.com/", { method: "GET" }, { allow: PUBLIC });
    } catch (e) {
      if (e instanceof SsrfError) throw e; // a policy/redirect bug must still fail the test
      console.warn("network egress unavailable, skipping real-fetch assertion:", (e as Error).message);
      return;
    }
    expect([200]).toContain(res.status);
  }, 20000);

  it("real safeFetch rejects a private-resolving host (no network)", async () => {
    await expect(
      safeFetch("https://internal.example/", { method: "GET" }, { allow: PUBLIC, resolve: async () => ["10.1.2.3"] }),
    ).rejects.toBeInstanceOf(SsrfError);
  });
});

describe("pinnedConnect hardening (default connector, local server)", () => {
  it.each([204, 205])("accepts an empty HTTP %i response in buffered and streaming modes", async (status) => {
    await withServer((_req, res) => res.writeHead(status).end(), async (url) => {
      for (const stream of [false, true]) {
        const res = await safeFetch(url, { method: "POST", body: "{}" }, { allow: LOOPBACK, stream, deadlineMs: 5_000 });
        expect(res.status).toBe(status);
        expect(res.body).toBeNull();
        expect(await res.text()).toBe("");
      }
    });
  });

  it("returns a null body for a HEAD response", async () => {
    await withServer((_req, res) => res.writeHead(200).end(), async (url) => {
      const res = await safeFetch(url, { method: "HEAD" }, { allow: LOOPBACK });
      expect(res.status).toBe(200);
      expect(res.body).toBeNull();
    });
  });

  it("rejects an oversized response body (> MAX_RESPONSE_BYTES)", async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        // Stream ~2 MB in chunks; the cap (1 MB) must abort before we finish.
        const chunk = Buffer.alloc(64 * 1024, 0x61);
        let sent = 0;
        const pump = () => {
          while (sent < 2_000_000) {
            sent += chunk.length;
            if (!res.write(chunk)) {
              res.once("drain", pump);
              return;
            }
          }
          res.end();
        };
        pump();
      },
      async (url) => {
        await expect(
          safeFetch(url, { method: "GET" }, { allow: LOOPBACK, resolve: r(["127.0.0.1"]) }),
        ).rejects.toThrow(/response too large/);
      },
    );
  }, 20000);

  it("resolves a small (< cap) response body", async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      },
      async (url) => {
        const res = await safeFetch(url, { method: "GET" }, { allow: LOOPBACK, resolve: r(["127.0.0.1"]) });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("ok");
      },
    );
  }, 20000);

  it("enforces a hard wall-clock deadline against a never-responding server", async () => {
    await withServer(
      () => {
        /* never respond: accept the socket but send nothing */
      },
      async (url) => {
        const started = Date.now();
        await expect(
          safeFetch(url, { method: "GET" }, { allow: LOOPBACK, resolve: r(["127.0.0.1"]), deadlineMs: 50 }),
        ).rejects.toThrow(/deadline exceeded/);
        expect(Date.now() - started).toBeLessThan(5_000);
      },
    );
  }, 20000);
});

describe("pinnedConnect STREAMING mode (stream:true, local server)", () => {
  it("disables the socket idle timeout during backpressure and restores it when reading resumes", async () => {
    const total = 32 * 1024 * 1024;
    const paused = Promise.withResolvers<http.ClientRequest>();
    const originalSetTimeout = http.ClientRequest.prototype.setTimeout;
    let reading = false;
    const timeout = vi.spyOn(http.ClientRequest.prototype, "setTimeout").mockImplementation(function (this: http.ClientRequest, ms, callback) {
      const result = originalSetTimeout.call(this, ms, callback);
      // Ignore the adapter's initial pause: wait for backpressure after socket reads start.
      if (ms > 0 && this.socket) reading = true;
      if (ms === 0 && reading) paused.resolve(this);
      return result;
    });
    try {
      await withServer((_req, res) => {
        res.writeHead(200, { "content-length": total });
        let sent = 0;
        const chunk = Buffer.alloc(64 * 1024, 7);
        const pump = () => {
          while (sent < total) {
            sent += chunk.length;
            if (!res.write(chunk)) { res.once("drain", pump); return; }
          }
          res.end();
        };
        pump();
      }, async url => {
        const response = await safeFetch(url, {}, { allow: LOOPBACK, stream: true });
        const reader = response.body!.getReader();
        let received = 0;
        try {
          const request = await paused.promise;
          expect(request.socket?.timeout).toBe(0);
          timeout.mockClear();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            received += value.length;
          }
          expect(received).toBe(total);
          expect(timeout).toHaveBeenCalledWith(15_000);
        } finally { await reader.cancel().catch(() => {}); }
      });
    } finally { timeout.mockRestore(); }
  });

  it("keeps the upstream paused when the consumer stops reading a large response", async () => {
    const total = 32 * 1024 * 1024;
    let sent = 0;
    await withServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      const bytes = Buffer.alloc(64 * 1024);
      const pump = () => {
        while (sent < total) {
          sent += bytes.length;
          if (!res.write(bytes)) { res.once("drain", pump); return; }
        }
        res.end();
      };
      pump();
    }, async url => {
      const response = await safeFetch(url, {}, { allow: LOOPBACK, stream: true });
      await new Promise(resolve => setTimeout(resolve, 200));
      const prefetched = sent;
      await response.body!.cancel();
      expect(prefetched).toBeLessThan(total);
    });
  });

  it("delivers a body LARGER than the 1MB webhook cap in full (no buffering cap in stream mode)", async () => {
    const TOTAL = 3_000_000; // > MAX_RESPONSE_BYTES (1MB): would be rejected in buffered mode
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        const chunk = Buffer.alloc(64 * 1024, 0x62);
        let sent = 0;
        const pump = () => {
          while (sent < TOTAL) {
            const n = Math.min(chunk.length, TOTAL - sent);
            sent += n;
            if (!res.write(chunk.subarray(0, n))) {
              res.once("drain", pump);
              return;
            }
          }
          res.end();
        };
        pump();
      },
      async (url) => {
        const res = await safeFetch(
          url,
          { method: "GET" },
          { allow: LOOPBACK, resolve: r(["127.0.0.1"]), stream: true },
        );
        expect(res.status).toBe(200);
        // Consumed incrementally via the web stream; full body arrives (no 1MB truncation).
        const body = new Uint8Array(await res.arrayBuffer());
        expect(body.byteLength).toBe(TOTAL);
      },
    );
  }, 20000);

  it("still rejects a 3xx BEFORE any body, in stream mode (redirect:error holds)", async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(302, { location: "https://evil.example/" });
        res.end("should-never-be-streamed");
      },
      async (url) => {
        await expect(
          safeFetch(url, { method: "GET" }, { allow: LOOPBACK, resolve: r(["127.0.0.1"]), stream: true }),
        ).rejects.toThrow(/refused redirect/);
      },
    );
  }, 20000);

  it("does NOT abort a slow trickle that runs PAST a short deadline (no wall-clock cap in stream mode)", async () => {
    const CHUNKS = 10;
    const GAP_MS = 40; // ~400ms total — well past the 50ms deadline we (deliberately) pass
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        let i = 0;
        const tick = () => {
          if (i++ >= CHUNKS) { res.end(); return; }
          res.write(Buffer.alloc(1024, 0x63)); // keep the socket active each tick
          setTimeout(tick, GAP_MS);
        };
        tick();
      },
      async (url) => {
        const started = Date.now();
        // deadlineMs:50 is IGNORED in stream mode; the steadily-progressing download must complete.
        const res = await safeFetch(
          url,
          { method: "GET" },
          { allow: LOOPBACK, resolve: r(["127.0.0.1"]), stream: true, deadlineMs: 50 },
        );
        const body = new Uint8Array(await res.arrayBuffer());
        expect(res.status).toBe(200);
        expect(body.byteLength).toBe(CHUNKS * 1024);
        expect(Date.now() - started).toBeGreaterThan(GAP_MS * (CHUNKS - 1)); // genuinely outran the deadline
      },
    );
  }, 20000);

  it("inactivity timeout fires MID-STREAM and propagates to the body reader (no unbounded hang)", async () => {
    // Server: write headers + a few bytes, then go SILENT (keep the socket open, send nothing more).
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.write(Buffer.alloc(8, 0x64)); // a few bytes, then deliberate silence (no end, no more data)
      },
      async (url) => {
        const started = Date.now();
        const res = await safeFetch(
          url,
          { method: "GET" },
          { allow: LOOPBACK, resolve: r(["127.0.0.1"]), stream: true, idleTimeoutMs: 80 },
        );
        expect(res.status).toBe(200);
        // The reader must REJECT once the injected 80ms inactivity timeout destroys the socket —
        // proving the timeout propagates through Readable.toWeb (no unbounded hang).
        await expect(new Response(res.body).arrayBuffer()).rejects.toThrow();
        expect(Date.now() - started).toBeLessThan(3_000); // bounded — not the 15s default
      },
    );
  }, 5000);

  it("PINS + refuses a private target BEFORE connecting, in stream mode (SsrfError, connector never reached)", async () => {
    // Pinning: the validated loopback IP reaches the local server (success proves the pin).
    await withServer(
      (_req, res) => { res.writeHead(200); res.end("pinned-ok"); },
      async (url) => {
        const res = await safeFetch(
          url,
          { method: "GET" },
          { allow: LOOPBACK, resolve: r(["127.0.0.1"]), stream: true },
        );
        expect(await res.text()).toBe("pinned-ok");
      },
    );
    // Fail-closed before connect: a private-resolving host never reaches the connector.
    let called = false;
    const connect = async () => { called = true; return new Response(""); };
    await expect(
      safeFetch("https://x/y", {}, { allow: PUBLIC, resolve: r(["10.0.0.1"]), connect, stream: true }),
    ).rejects.toBeInstanceOf(SsrfError);
    expect(called).toBe(false);
  }, 20000);
});

describe("safeFetch with several resolved addresses", () => {
  const BOTH = ["::1", "127.0.0.1"];
  /** The real connector, recording which addresses were tried. */
  const recording = (tried: string[], delayMs = 0): Connector => async (a) => {
    tried.push(a.pinnedIp);
    try {
      return await pinnedConnect(a);
    } catch (e) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      throw e;
    }
  };
  /** A name, not an IP literal, so the pinned address decides where the socket goes. */
  const named = (url: string) => url.replace("127.0.0.1", "localhost");
  async function closedUrl(): Promise<string> {
    let closed = "";
    await withServer(() => {}, async (url) => { closed = named(url); });
    return closed;
  }

  it.each([false, true])("uses the next address when the first refuses the connection (stream: %s)", async (stream) => {
    const bodies: string[] = [];
    await withServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => { bodies.push(body); res.end("ok"); });
    }, async (url) => {
      const tried: string[] = [];
      const res = await safeFetch(named(url), { method: "POST", body: "{}" }, { allow: LOOPBACK, resolve: r(BOTH), connect: recording(tried), stream });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("ok");
      expect(tried).toEqual(BOTH);
      expect(bodies).toEqual(["{}"]);
    });
  });

  it("returns the last connection error when every address refuses", async () => {
    const tried: string[] = [];
    await expect(
      safeFetch(await closedUrl(), {}, { allow: LOOPBACK, resolve: r(BOTH), connect: recording(tried) }),
    ).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(tried).toEqual(BOTH);
  });

  it("asks the resolver once and connects nowhere when one address is refused by policy", async () => {
    const resolve = vi.fn(r(["8.8.8.8", "10.0.0.1"]));
    const tried: string[] = [];
    await expect(safeFetch("http://x/y", {}, { allow: PUBLIC, resolve, connect: recording(tried) })).rejects.toBeInstanceOf(SsrfError);
    expect(tried).toEqual([]);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it.each(["drop", "ETIMEDOUT"])("sends a POST once when it fails after connecting (%s)", async (failure) => {
    let hits = 0;
    let sent: http.ClientRequest | undefined;
    const original = http.request;
    const spy = vi.spyOn(http, "request").mockImplementation(((...args: Parameters<typeof http.request>) => (sent = original(...args))) as typeof http.request);
    const server = http.createServer((req) => {
      hits++;
      req.resume();
      req.on("end", () => {
        if (failure === "drop") req.socket.destroy();
        else sent!.destroy(Object.assign(new Error("timed out"), { code: failure }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const tried: string[] = [];
      const url = `http://localhost:${(server.address() as AddressInfo).port}/`;
      await expect(
        safeFetch(url, { method: "POST", body: "{}" }, { allow: LOOPBACK, resolve: r(["127.0.0.1", "::1"]), connect: recording(tried) }),
      ).rejects.toMatchObject({ code: failure === "drop" ? "ECONNRESET" : failure });
      expect(tried).toEqual(["127.0.0.1"]);
      expect(hits).toBe(1);
    } finally {
      spy.mockRestore();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it.each([false, true])("does not start another attempt once the time limit is used up (stream: %s)", async (stream) => {
    const tried: string[] = [];
    await expect(
      safeFetch(await closedUrl(), {}, { allow: LOOPBACK, resolve: r(BOTH), connect: recording(tried, 60), stream, deadlineMs: stream ? undefined : 40, idleTimeoutMs: stream ? 40 : undefined }),
    ).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(tried).toEqual(["::1"]);
  });

  it("gives a later attempt only the time that is left", async () => {
    const deadlines: number[] = [];
    const delayed = recording([], 60);
    await expect(
      safeFetch(await closedUrl(), {}, { allow: LOOPBACK, resolve: r(BOTH), connect: (a) => { deadlines.push(a.deadlineMs!); return delayed(a); }, deadlineMs: 5_000 }),
    ).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(deadlines).toHaveLength(2);
    expect(deadlines[1]).toBeLessThanOrEqual(4_950);
  });
});
