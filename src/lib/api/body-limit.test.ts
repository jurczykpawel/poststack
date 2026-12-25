import { describe, it, expect } from "vitest";
import { invalidJson, parseJsonBody, readJsonBody } from "./body-limit";

function jsonReq(body: string) {
  return new Request("http://x", { method: "POST", body });
}

describe("parseJsonBody", () => {
  it("parses a valid small JSON body", async () => {
    const result = await parseJsonBody(jsonReq(JSON.stringify({ hello: "world" })));
    expect(result).toEqual({ hello: "world" });
  });

  it("returns null for a body over the size limit", async () => {
    const big = JSON.stringify({ x: "a".repeat(50_000) });
    expect(await parseJsonBody(jsonReq(big), 1024)).toBeNull();
  });

  it("returns null for malformed JSON", async () => {
    expect(await parseJsonBody(jsonReq("{ not valid json"))).toBeNull();
  });

  it("returns null for an empty body", async () => {
    expect(await parseJsonBody(new Request("http://x", { method: "POST" }))).toBeNull();
  });

  it("returns null when Content-Length already exceeds the limit", async () => {
    const req = new Request("http://x", {
      method: "POST",
      headers: { "content-length": "99999" },
      body: JSON.stringify({ ok: true }),
    });
    expect(await parseJsonBody(req, 1024)).toBeNull();
  });
});

describe("readJsonBody", () => {
  const refusal = { status: 422, code: "validation_error", message: "Request body is not valid JSON." };

  it("parses JSON and gives the fallback only for an empty body", async () => {
    expect(await readJsonBody(jsonReq('{"a":1}'), {})).toEqual({ a: 1 });
    expect(await readJsonBody(jsonReq(""), {})).toEqual({});
    expect(await readJsonBody(new Request("http://x", { method: "POST" }), null)).toBeNull();
  });

  it("throws for a body that is not JSON", async () => {
    await expect(readJsonBody(jsonReq('{"a":'), {})).rejects.toMatchObject(refusal);
  });

  it("lets a size-limited route refuse broken JSON the same way", async () => {
    await expect(parseJsonBody(jsonReq("{"), 1024, invalidJson)).rejects.toMatchObject(refusal);
    expect(await parseJsonBody(jsonReq(""), 1024, invalidJson)).toBeNull();
  });
});
