import { createHash } from "crypto";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { LICENSE_WAIT } from "@/lib/license/remote";
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { makeTestKey, makeClaims, type TestKey } from "@/lib/license/__fixtures__/keys";
import type { JwksKey } from "@/lib/license/format";

const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

// Real-Postgres integration for the license store + gate. Required env is set
// before the dynamic imports so the validated env singleton picks it up.
const TEST_DB = process.env.TEST_DATABASE_URL;

let gate: typeof import("./gate");
let store: typeof import("./store");
let jwks: typeof import("./jwks");
let revocation: typeof import("./revocation");
let db: typeof import("@/lib/db").db;
let schema: typeof import("@/db/schema");

let key: TestKey;
let badKey: TestKey;
let ownKey: TestKey;
const OWN_JWKS_URL = "http://own-server.test/jwks";

function jwksFetch(keys: JwksKey[]): (url: string) => Promise<Response> {
  return async () => new Response(JSON.stringify({ keys }), { status: 200 });
}
// Routes by URL: the JWKS path gets keys, the revocation path gets the CRL bucket. Mirrors the
// real server: hashes the revoked order ids and returns only those whose SHA-256 matches the
// requested hex `prefix` (k-anonymity range query).
function fetchWith(keys: JwksKey[], revoked: string[] = []): (url: string) => Promise<Response> {
  return async (url: string) => {
    if (url.includes("/revoked")) {
      const prefix = new URL(url).searchParams.get("prefix") ?? "";
      const order_hashes = revoked.map(sha256Hex).filter((h) => h.startsWith(prefix));
      return new Response(JSON.stringify({ order_hashes }), { status: 200 });
    }
    return new Response(JSON.stringify({ keys }), { status: 200 });
  };
}
const failFetch = async () => {
  throw new Error("jwks unreachable");
};

beforeAll(async () => {
  if (!TEST_DB) return;
  key = await makeTestKey("kid-1");
  badKey = await makeTestKey("kid-1"); // same kid, different key -> bad signature
  process.env.DATABASE_URL = TEST_DB;
  // Retired settings, set for the whole file: none of them may have any effect.
  ownKey = await makeTestKey("kid-own");
  process.env.LICENSE_JWKS_URL = OWN_JWKS_URL;
  process.env.SELLF_JWKS_FALLBACK = JSON.stringify({ keys: [ownKey.jwk] });
  process.env.LICENSE_REVOCATION_URL = "";
  process.env.JWT_SECRET ??= "test-jwt-secret-至少-32-characters-长!!";
  process.env.ENCRYPTION_KEY ??= "0".repeat(64);
  process.env.APP_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "test-cron-secret-at-least-32-chars!!";
  // LICENSE_KEY intentionally left empty in this file (no env token).
  gate = await import("./gate");
  store = await import("./store");
  jwks = await import("./jwks");
  revocation = await import("./revocation");
  ({ db } = await import("@/lib/db"));
  schema = await import("@/db/schema");
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await db.delete(schema.instanceLicense);
  jwks.__resetJwksCache();
  revocation.__resetRevocationCache();
  gate.invalidateLicenseCache();
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(schema.instanceLicense);
});

describe("license gate (real Postgres)", () => {
  it("is free with no token anywhere", async () => {
    if (!TEST_DB) return;
    const state = await gate.refreshLicense({ fetchImpl: jwksFetch([key.jwk]) });
    expect(state.status).toBe("none");
    expect(state.features.size).toBe(0);
    expect(await gate.hasFeature("personalization")).toBe(false);
  });

  it("a license stored by another process unlocks features at once, not after the cache expires", async () => {
    if (!TEST_DB) return;
    expect(await gate.hasFeature("outbound_webhooks")).toBe(false); // this process (the worker) caches FREE
    // The web process stores a new token; nothing invalidates this process's cache.
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro" }));
    const { LICENSE_JWKS_URL } = await import("@/lib/license/seller");
    await jwks.getJwks({ url: LICENSE_JWKS_URL, fetchImpl: jwksFetch([key.jwk]), now: Date.now() });
    await store.persistLicenseState({ token, status: "active", tier: "pro", expiresAt: null, lastError: null });
    expect(await gate.hasFeature("outbound_webhooks")).toBe(true);
  });

  it("activates a valid token and unlocks its tier features", async () => {
    if (!TEST_DB) return;
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro" }));
    const res = await gate.setLicense(token, { fetchImpl: jwksFetch([key.jwk]) });
    expect(res.ok).toBe(true);
    expect(res.state.status).toBe("active");
    expect(res.state.tier).toBe("pro");
    expect(await gate.hasFeature("personalization")).toBe(true);
  });

  it("stores the token encrypted, never in plaintext", async () => {
    if (!TEST_DB) return;
    const token = await key.sign(makeClaims({ kid: "kid-1" }));
    await gate.setLicense(token, { fetchImpl: jwksFetch([key.jwk]) });
    const row = await db.query.instanceLicense.findFirst();
    expect(row?.token).toBeTruthy();
    expect(row?.token).not.toBe(token);
    expect(row?.token).toContain(":"); // iv:authTag:ciphertext
    const { token: resolved } = await store.resolveTokenSource();
    expect(resolved).toBe(token); // round-trips back to plaintext
  });

  it("fail-safe: an undecryptable stored token falls back to free instead of throwing", async () => {
    if (!TEST_DB) return;
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro" }));
    await gate.setLicense(token, { fetchImpl: jwksFetch([key.jwk]) });
    // Simulate a rotated ENCRYPTION_KEY: the stored ciphertext can no longer be decrypted. Publishing
    // resolves through the license check (BRANDLIMIT1) — a throw here would brick it, so it must degrade.
    const prevKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = "different-key-at-least-32-characters-long!!";
    try {
      await expect(store.resolveTokenSource()).resolves.toMatchObject({ token: null, source: "none" });
      gate.invalidateLicenseCache();
      const state = await gate.refreshLicense({ fetchImpl: jwksFetch([key.jwk]) });
      expect(state.tier).toBeNull();
      expect(state.features.size).toBe(0);
    } finally {
      process.env.ENCRYPTION_KEY = prevKey;
    }
  });

  it("rejects a bad-signature token without storing it", async () => {
    if (!TEST_DB) return;
    const token = await badKey.sign(makeClaims({ kid: "kid-1" }));
    const res = await gate.setLicense(token, { fetchImpl: jwksFetch([key.jwk]) });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("bad_signature");
    const row = await db.query.instanceLicense.findFirst();
    expect(row?.token).toBeNull();
    expect(row?.status).toBe("invalid");
  });

  it("treats an expired token as expired/free (no feature leak)", async () => {
    if (!TEST_DB) return;
    const token = await key.sign(makeClaims({ kid: "kid-1", exp: 1000 }));
    await store.persistLicenseState({ token, status: "active", tier: "pro", expiresAt: null, lastError: null });
    const state = await gate.refreshLicense({ fetchImpl: jwksFetch([key.jwk]) });
    expect(state.status).toBe("expired");
    expect(await gate.hasFeature("personalization")).toBe(false);
  });

  it("requireFeature throws ProRequiredError when locked", async () => {
    if (!TEST_DB) return;
    await gate.refreshLicense({ fetchImpl: jwksFetch([key.jwk]) });
    await expect(gate.requireFeature("personalization")).rejects.toBeInstanceOf(gate.ProRequiredError);
  });

  // Per-domain binding: instanceHost() derives from APP_URL (http://localhost:3000 → "localhost").
  it("activates a domain-bound token whose domain covers this instance host", async () => {
    if (!TEST_DB) return;
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro", domain: "localhost" }));
    const res = await gate.setLicense(token, { fetchImpl: jwksFetch([key.jwk]) });
    expect(res.ok).toBe(true);
    expect(res.state.status).toBe("active");
    expect(await gate.hasFeature("personalization")).toBe(true);
  });

  it("rejects a domain-bound token issued for a different domain (no feature leak, not stored)", async () => {
    if (!TEST_DB) return;
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro", domain: "example.com" }));
    const res = await gate.setLicense(token, { fetchImpl: jwksFetch([key.jwk]) });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("wrong_domain");
    const row = await db.query.instanceLicense.findFirst();
    expect(row?.token).toBeNull(); // unusable token never stored
    expect(row?.status).toBe("invalid");
    expect(await gate.hasFeature("personalization")).toBe(false);
  });

  it("a smuggled domain-bound token in the DB does not grant features on the wrong host", async () => {
    if (!TEST_DB) return;
    // Simulate a token planted/persisted as active for another domain, then a fresh refresh.
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro", domain: "example.com" }));
    await store.persistLicenseState({ token, status: "active", tier: "pro", expiresAt: null, lastError: null });
    const state = await gate.refreshLicense({ fetchImpl: jwksFetch([key.jwk]) });
    expect(state.status).toBe("invalid");
    expect(state.features.size).toBe(0);
    const row = await db.query.instanceLicense.findFirst();
    expect(row?.last_error).toBe("wrong_domain");
  });

  it("serves stale keys during a JWKS outage (PRO survives)", async () => {
    if (!TEST_DB) return;
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro" }));
    await gate.setLicense(token, { fetchImpl: jwksFetch([key.jwk]) }); // warms cache + snapshot
    gate.invalidateLicenseCache();
    const state = await gate.refreshLicense({ fetchImpl: failFetch });
    expect(state.status).toBe("active"); // stale in-memory cache / DB snapshot
    expect(state.features.has("personalization")).toBe(true);
  });

  it("revokes an active token whose order is on the seller CRL", async () => {
    if (!TEST_DB) return;
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro", order: "ord-refunded" }));
    await store.persistLicenseState({ token, status: "active", tier: "pro", expiresAt: null, lastError: null });
    const state = await gate.refreshLicense({ fetchImpl: fetchWith([key.jwk], ["ord-refunded"]) });
    expect(state.status).toBe("invalid");
    expect(state.features.size).toBe(0);
    const row = await db.query.instanceLicense.findFirst();
    expect(row?.last_error).toBe("revoked");
  });

  it("setLicense rejects a token whose order is revoked", async () => {
    if (!TEST_DB) return;
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro", order: "ord-refunded" }));
    const res = await gate.setLicense(token, { fetchImpl: fetchWith([key.jwk], ["ord-refunded"]) });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("revoked");
    const row = await db.query.instanceLicense.findFirst();
    expect(row?.token).toBeNull(); // a revoked token is never stored
  });

  it("keeps an active token whose order is NOT on the CRL", async () => {
    if (!TEST_DB) return;
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro", order: "ord-good" }));
    const res = await gate.setLicense(token, { fetchImpl: fetchWith([key.jwk], ["someone-else"]) });
    expect(res.ok).toBe(true);
    expect(res.state.status).toBe("active");
  });

  it("fails OPEN: an unreachable CRL never revokes a valid token", async () => {
    if (!TEST_DB) return;
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro", order: "ord-x" }));
    // JWKS resolves, but the revocation endpoint is down → must NOT lock out the customer.
    const fetchImpl = async (url: string) => {
      if (url.includes("/revoked")) throw new Error("crl down");
      return new Response(JSON.stringify({ keys: [key.jwk] }), { status: 200 });
    };
    const res = await gate.setLicense(token, { fetchImpl });
    expect(res.ok).toBe(true);
    expect(res.state.status).toBe("active");
  });

  it("clearing a stored token reverts to free", async () => {
    if (!TEST_DB) return;
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro" }));
    await gate.setLicense(token, { fetchImpl: jwksFetch([key.jwk]) });
    const after = await gate.clearLicense({ fetchImpl: jwksFetch([key.jwk]) });
    expect(after.status).toBe("none");
    expect(await gate.hasFeature("personalization")).toBe(false);
  });

  it("caches state and invalidates on demand", async () => {
    if (!TEST_DB) return;
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro" }));
    await gate.setLicense(token, { fetchImpl: jwksFetch([key.jwk]) });
    // Underlying token cleared directly in DB, but cache should still report active.
    await db.update(schema.instanceLicense).set({ token: null });
    expect((await gate.getInstanceLicense()).status).toBe("active");
    gate.invalidateLicenseCache();
    expect((await gate.getInstanceLicense({ fetchImpl: jwksFetch([key.jwk]) })).status).toBe("none");
  });
});

describe("per-area entitlements (real Postgres)", () => {
  it("an all-access token (no products claim) entitles every area and unlocks both wings", async () => {
    if (!TEST_DB) return;
    // makeClaims defaults product to "poststack" → all areas; no explicit products claim.
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro" }));
    await gate.setLicense(token, { fetchImpl: jwksFetch([key.jwk]) });
    const products = await gate.entitledProducts();
    expect(products).toEqual(new Set(["core", "publishing", "replies"]));
    // a replies feature AND a publishing feature both pass (zero behaviour change day-1).
    await expect(gate.requireFeature("sequences")).resolves.toBeUndefined();
    await expect(gate.requireFeature("multi_brand")).resolves.toBeUndefined();
  });

  it("a publishing-only token unlocks publishing but 402s a replies feature with an area-aware message", async () => {
    if (!TEST_DB) return;
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro", products: ["publishing"] }));
    await gate.setLicense(token, { fetchImpl: jwksFetch([key.jwk]) });
    expect(await gate.entitledProducts()).toEqual(new Set(["core", "publishing"]));
    await expect(gate.requireFeature("multi_brand")).resolves.toBeUndefined();
    await expect(gate.requireFeature("sequences")).rejects.toBeInstanceOf(gate.ProRequiredError);
    await gate.requireFeature("sequences").catch((e: Error) => {
      expect(e.message).toMatch(/replies product/);
    });
  });

  it("a replies-only token unlocks replies but 402s a publishing feature", async () => {
    if (!TEST_DB) return;
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro", products: ["replies"] }));
    await gate.setLicense(token, { fetchImpl: jwksFetch([key.jwk]) });
    expect(await gate.entitledProducts()).toEqual(new Set(["core", "replies"]));
    await expect(gate.requireFeature("sequences")).resolves.toBeUndefined();
    await expect(gate.requireFeature("multi_brand")).rejects.toBeInstanceOf(gate.ProRequiredError);
  });

  it("gates multi_workspace to business, not pro (preserved)", async () => {
    if (!TEST_DB) return;
    const pro = await key.sign(makeClaims({ kid: "kid-1", tier: "pro" }));
    await gate.setLicense(pro, { fetchImpl: jwksFetch([key.jwk]) });
    expect(await gate.hasFeature("multi_workspace")).toBe(false);
    gate.invalidateLicenseCache();
    const biz = await key.sign(makeClaims({ kid: "kid-1", tier: "business" }));
    await gate.setLicense(biz, { fetchImpl: jwksFetch([key.jwk]) });
    expect(await gate.hasFeature("multi_workspace")).toBe(true);
  });
});

describe("keys come only from the official seller (real Postgres)", () => {
  afterEach(() => vi.unstubAllGlobals());

  // The network as the process sees it: any other address serves its own key.
  function network(official: (url: string) => Promise<Response>): void {
    vi.stubGlobal("fetch", async (url: string) =>
      url.startsWith("https://sellf.techskills.academy/") ? official(url) : jwksFetch([ownKey.jwk])(url));
  }

  it("stays free with a token signed by a key from another JWKS address", async () => {
    if (!TEST_DB) return;
    network(fetchWith([key.jwk]));
    const res = await gate.setLicense(await ownKey.sign(makeClaims({ kid: "kid-own", tier: "pro" })));
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("unknown_kid");
    expect(await gate.hasFeature("personalization")).toBe(false);
  });

  it("stays free with that token when the seller is unreachable and no copy is saved", async () => {
    if (!TEST_DB) return;
    network(failFetch);
    const token = await ownKey.sign(makeClaims({ kid: "kid-own", tier: "pro" }));
    await store.persistLicenseState({ token, status: "active", tier: "pro", expiresAt: null, lastError: null });
    const state = await gate.refreshLicense();
    expect(state.tier).toBeNull();
    expect(state.features.size).toBe(0);
  });

  it("activates an official token, and keeps it on the saved key copy after a restart during an outage", async () => {
    if (!TEST_DB) return;
    network(fetchWith([key.jwk]));
    const res = await gate.setLicense(await key.sign(makeClaims({ kid: "kid-1", tier: "pro" })));
    expect(res.ok).toBe(true);
    jwks.__resetJwksCache();
    gate.invalidateLicenseCache();
    network(failFetch);
    const state = await gate.refreshLicense();
    expect(state.status).toBe("active");
    expect(state.features.has("personalization")).toBe(true);
  });
});

describe("license server that does not answer (real Postgres, real local HTTP server)", () => {
  type Mode = "silent" | "headers" | "ok" | "slow";
  let server: Server;
  let mode: Mode;
  let revoked: string[];
  let requests: string[];
  const nativeFetch = globalThis.fetch;
  const realNow = Date.now.bind(Date);
  const defaults = { ...LICENSE_WAIT };
  const TOTAL = 300;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://local");
      const path = url.pathname.endsWith("/revoked") ? "revoked" : "jwks";
      requests.push(path);
      if (mode === "silent") return;
      res.writeHead(200, { "content-type": "application/json" });
      if (mode === "headers") return void res.flushHeaders();
      const prefix = url.searchParams.get("prefix") ?? "";
      const body = path === "jwks" ? { keys: [key.jwk] } : { order_hashes: revoked.map(sha256Hex).filter((h) => h.startsWith(prefix)) };
      setTimeout(() => res.end(JSON.stringify(body)), mode === "slow" ? TOTAL + 200 : 0);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  beforeEach(() => {
    mode = "ok";
    revoked = [];
    requests = [];
    Object.assign(LICENSE_WAIT, { totalMs: TOTAL, requestMs: 1500, minMs: 50 });
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      const target = new URL(url);
      return nativeFetch(local + target.pathname + target.search, init);
    });
  });
  afterEach(() => {
    server.closeAllConnections();
    Object.assign(LICENSE_WAIT, defaults);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function store_(order = "ord-1"): Promise<void> {
    const token = await key.sign(makeClaims({ kid: "kid-1", tier: "pro", order }));
    await store.persistLicenseState({ token, status: "active", tier: "pro", expiresAt: null, lastError: null });
  }
  async function timed<T>(run: () => Promise<T>): Promise<{ value: T; ms: number }> {
    const start = performance.now();
    const value = await run();
    return { value, ms: performance.now() - start };
  }

  for (const silence of ["silent", "headers"] as const) {
    it(`keeps a valid license on the saved keys, then does not wait again (${silence})`, async () => {
      if (!TEST_DB) return;
      await store_();
      await store.writeJwksSnapshot([key.jwk]);
      mode = silence;
      const first = await timed(() => gate.refreshLicense());
      expect(first.value.status).toBe("active");
      expect(first.ms).toBeLessThan(TOTAL + 400);
      gate.invalidateLicenseCache();
      const second = await timed(() => gate.refreshLicense());
      expect(second.value.status).toBe("active");
      expect(second.ms).toBeLessThan(TOTAL / 2);
      expect(requests).toEqual(["jwks", "revoked"]);
    }, 5000);

    it(`reports jwks_error in bounded time without keys and activates once the server is back (${silence})`, async () => {
      if (!TEST_DB) return;
      await store_();
      mode = silence;
      const first = await timed(() => gate.refreshLicense());
      expect(first.value.status).toBe("invalid");
      expect(first.ms).toBeLessThan(LICENSE_WAIT.requestMs + 400);
      expect((await store.readLicenseRow())?.lastError).toBe("jwks_error");
      mode = "ok";
      expect((await gate.refreshLicense()).status).toBe("active");
    }, 5000);
  }

  it("keeps a known revoked license revoked while the server is silent", async () => {
    if (!TEST_DB) return;
    await store_("ord-refunded");
    revoked = ["ord-refunded"];
    expect((await gate.refreshLicense()).status).toBe("invalid");
    mode = "silent";
    gate.invalidateLicenseCache();
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 6 * 60_000); // both memory caches are due
    const state = await gate.refreshLicense();
    expect(state.status).toBe("invalid");
    expect((await store.readLicenseRow())?.lastError).toBe("revoked");
  }, 5000);

  it("applies a revocation list that arrives after the wait is over", async () => {
    if (!TEST_DB) return;
    await store_("ord-refunded");
    await store.writeJwksSnapshot([key.jwk]);
    revoked = ["ord-refunded"];
    mode = "slow";
    await gate.refreshLicense();
    await new Promise((done) => setTimeout(done, TOTAL + 400));
    gate.invalidateLicenseCache();
    expect((await gate.refreshLicense()).status).toBe("invalid");
  }, 5000);

  it("shares one request per address between parallel feature checks", async () => {
    if (!TEST_DB) return;
    await store_();
    await store.writeJwksSnapshot([key.jwk]);
    mode = "silent";
    const all = await Promise.all(Array.from({ length: 10 }, () => gate.hasFeature("personalization")));
    expect(all).toEqual(Array(10).fill(true));
    expect(requests).toEqual(["jwks", "revoked"]);
  }, 5000);

  it("activates on a slow server when no keys are saved yet", async () => {
    if (!TEST_DB) return;
    mode = "slow";
    const res = await gate.setLicense(await key.sign(makeClaims({ kid: "kid-1", tier: "pro" })));
    expect(res.ok).toBe(true);
    expect(res.state.status).toBe("active");
  }, 5000);

  it("asks the server at once when the administrator pastes or removes a key", async () => {
    if (!TEST_DB) return;
    await store_();
    await store.writeJwksSnapshot([key.jwk]);
    mode = "silent";
    await gate.refreshLicense();
    mode = "ok";
    requests = [];
    const res = await gate.setLicense(await key.sign(makeClaims({ kid: "kid-1", tier: "pro" })));
    expect(res.ok).toBe(true);
    expect(requests).toEqual(["jwks", "revoked"]);
  }, 5000);
});
