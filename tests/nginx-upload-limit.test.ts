import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mediaMaxBytes } from "@/lib/media/read-capped";

const conf = readFileSync(join(process.cwd(), "docker/nginx.conf"), "utf8");

describe("bundled nginx", () => {
  it("lets the media upload route accept what the app accepts", () => {
    const media = conf.match(/location = \/api\/v1\/media \{([^}]*)\}/)?.[1] ?? "";
    const limit = Number(media.match(/client_max_body_size (\d+)M;/)?.[1] ?? 0) * 1024 ** 2;
    expect(limit).toBe(mediaMaxBytes());
  });
});
