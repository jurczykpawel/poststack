import { afterEach, expect, it, vi } from "vitest";

async function load(origins: string) {
  vi.resetModules();
  vi.stubEnv("APP_URL", "https://app.example/");
  vi.stubEnv("OAUTH_CALLBACK_ORIGINS", origins);
  vi.stubEnv("DATABASE_URL", "postgres://localhost/test");
  for (const key of ["JWT_SECRET", "ENCRYPTION_KEY", "CRON_SECRET"]) vi.stubEnv(key, "a".repeat(32));
  await import("./env");
  return (await import("./public-origin")).oauthRedirectUri;
}

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["", "app", "app"],
  ["tiktok=https://old.example", "old", "app"],
  ["*=https://old.example,tiktok=https://new.example", "new", "old"],
])("selects registered callbacks for %s", async (origins, tiktok, youtube) => {
  const uri = await load(origins);
  expect(uri("connect/tiktok")).toBe(`https://${tiktok}.example/api/oauth/connect/tiktok/callback`);
  expect(uri("youtube")).toBe(`https://${youtube}.example/api/oauth/youtube/callback`);
});

it.each(["tiktok=old.example", "tiktok=https://old.example/path", "tiktko=https://old.example"])(
  "rejects %s at startup", async (value) => {
    await expect(load(value)).rejects.toThrow("OAUTH_CALLBACK_ORIGINS");
  },
);
