import { EventEmitter } from "node:events";
import type { Page } from "@playwright/test";
import { describe, expect, it } from "vitest";
import { watchConsole } from "../e2e/helpers";

function failedRequest(url: string, errorText: string): string[] {
  const page = new EventEmitter();
  const { errors } = watchConsole(page as unknown as Page);
  page.emit("requestfailed", { url: () => url, method: () => "GET", failure: () => ({ errorText }) });
  return errors;
}

describe("watchConsole failed requests", () => {
  const font = "http://127.0.0.1:3099/static/fonts/geist-mono-500-latin.woff2";

  it("ignores a static file whose loading was aborted by a navigation", () => {
    expect(failedRequest(font, "net::ERR_ABORTED")).toEqual([]);
  });

  it.each([
    [font, "net::ERR_CONNECTION_REFUSED"],
    ["http://127.0.0.1:3099/api/v1/posts", "net::ERR_ABORTED"],
    ["http://127.0.0.1:3099/inbox?next=/static/", "net::ERR_ABORTED"],
  ])("reports %s failing with %s", (url, errorText) => {
    expect(failedRequest(url, errorText)).toEqual([`requestfailed: GET ${url} — ${errorText}`]);
  });
});
