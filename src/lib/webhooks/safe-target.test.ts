import { describe, it, expect, beforeEach, vi } from "vitest";
import type { Resolver } from "@/lib/net/safe-fetch";
import type { IpCategory } from "@/lib/net/ip-classify";

// The webhook policy reads a single resolved boolean (env.WEBHOOK_ALLOW_PRIVATE_TARGETS). To exercise
// both states we mock @/lib/env per-describe and re-import safe-target after resetModules, so each
// block loads a module bound to the intended flag value.

async function loadWithFlag(flag: boolean) {
  vi.resetModules();
  vi.doMock("@/lib/env", () => ({ env: { WEBHOOK_ALLOW_PRIVATE_TARGETS: flag } }));
  return import("./safe-target");
}

const resolverTo = (ip: string): Resolver => async () => [ip];

describe("webhookAllow — flag OFF (secure-by-default)", () => {
  let webhookAllow: () => ReadonlySet<IpCategory>;
  let assertSafeWebhookTarget: (typeof import("./safe-target"))["assertSafeWebhookTarget"];

  beforeEach(async () => {
    ({ webhookAllow, assertSafeWebhookTarget } = await loadWithFlag(false));
  });

  it("allows public only", () => {
    expect([...webhookAllow()]).toEqual(["public"]);
  });

  it("rejects a private (192.168.x) target", async () => {
    await expect(
      assertSafeWebhookTarget("http://internal.example.com/hook", { resolve: resolverTo("192.168.1.5") }),
    ).rejects.toThrow(/refused/);
  });

  it("rejects cloud-metadata (169.254.169.254)", async () => {
    await expect(
      assertSafeWebhookTarget("http://metadata.example.com/hook", { resolve: resolverTo("169.254.169.254") }),
    ).rejects.toThrow(/refused/);
  });

  it("resolves a public target", async () => {
    await expect(
      assertSafeWebhookTarget("https://hooks.example.com/x", { resolve: resolverTo("93.184.216.34") }),
    ).resolves.toMatchObject({ pinnedIp: "93.184.216.34" });
  });
});

describe("webhookAllow — flag ON (self-host opt-in)", () => {
  let webhookAllow: () => ReadonlySet<IpCategory>;
  let assertSafeWebhookTarget: (typeof import("./safe-target"))["assertSafeWebhookTarget"];

  beforeEach(async () => {
    ({ webhookAllow, assertSafeWebhookTarget } = await loadWithFlag(true));
  });

  it("includes public+loopback+private+cgnat", () => {
    const a = webhookAllow();
    for (const c of ["public", "loopback", "private", "cgnat"] as const) expect(a.has(c)).toBe(true);
  });

  it("NEVER includes link_local/unspecified/multicast/unknown", () => {
    const a = webhookAllow();
    for (const c of ["link_local", "unspecified", "multicast", "unknown"] as const) expect(a.has(c)).toBe(false);
  });

  it("now resolves a private (192.168.x) target", async () => {
    await expect(
      assertSafeWebhookTarget("http://internal.example.com/hook", { resolve: resolverTo("192.168.1.5") }),
    ).resolves.toMatchObject({ pinnedIp: "192.168.1.5" });
  });

  it("STILL rejects cloud-metadata (169.254.169.254) — blocked by the core regardless of flag", async () => {
    await expect(
      assertSafeWebhookTarget("http://metadata.example.com/hook", { resolve: resolverTo("169.254.169.254") }),
    ).rejects.toThrow(/refused/);
  });
});

describe("webhookUrlError — host name syntax (checked at save time)", () => {
  it.each(["https://q4r2do..example.com/x", `https://${"a".repeat(64)}.example.com/x`, "https://-lead.example.com/x", "https://trail-.example.com/x"])(
    "rejects %s", async (url) => {
      const { webhookUrlError, INVALID_WEBHOOK_HOST } = await loadWithFlag(false);
      expect(await webhookUrlError(url)).toBe(INVALID_WEBHOOK_HOST);
    });

  it.each(["https://hooks.example.com/x", "https://example.com./x", "http://n8n_main:5678/x", "https://xn--bcher-kva.example/x", "https://93.184.216.34/x"])(
    "accepts %s", async (url) => {
      const { webhookUrlError } = await loadWithFlag(true);
      expect(await webhookUrlError(url)).toBeNull();
    });
});

describe("credentials in the address", () => {
  it("refuses a user name or password and says where they belong", async () => {
    const m = await loadWithFlag(false);
    for (const url of ["https://user:pw@hooks.example.com/x", "https://token@hooks.example.com/x", "http://:pw@hooks.example.com/x"]) {
      expect(await m.webhookUrlError(url), url).toBe(m.WEBHOOK_URL_CREDENTIALS);
    }
    expect(await m.webhookUrlError("https://hooks.example.com/x?to=a@b.co")).toBeNull();
  });

  it("masks user name and password, and leaves other addresses as typed", async () => {
    const { maskUrlCredentials } = await import("@/lib/notifications/webhook-url");
    expect(maskUrlCredentials(Object.assign(new URL("https://hooks.example.com/x?a=1"), { username: "user", password: "pw-secret" }).href)).toBe("https://***:***@hooks.example.com/x?a=1");
    expect(maskUrlCredentials("https://tok-secret@hooks.example.com/x")).toBe("https://***@hooks.example.com/x");
    expect(maskUrlCredentials("https://Hooks.example.com")).toBe("https://Hooks.example.com");
    expect(maskUrlCredentials("not a url")).toBe("not a url");
  });

  it("masks credentials in a saved address that no longer parses, and keeps it on re-submit", async () => {
    const { maskUrlCredentials, keepsStoredUrl } = await import("@/lib/notifications/webhook-url");
    for (const [rest, shown] of [["pa/ss@h.example/x", "https://***@h.example/x"], ["p@w@h.example:99999/x", "https://***@h.example:99999/x"]]) {
      const stored = `https://${["user", rest].join(":")}`;
      expect(maskUrlCredentials(stored)).toBe(shown);
      expect(keepsStoredUrl(shown, stored)).toBe(true);
    }
    expect(maskUrlCredentials("https://h.example:99999/x")).toBe("https://h.example:99999/x");
  });
});
