import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

type Listener = (event: Record<string, unknown>) => void;

function loadScript(): Map<string, Listener> {
  const listeners = new Map<string, Listener>();
  runInNewContext(readFileSync("src/server/ui/static/view-transitions.js", "utf8"), {
    DOMException,
    window: { addEventListener: (name: string, callback: Listener) => listeners.set(name, callback) },
  });
  return listeners;
}

describe("document transition lifecycle", () => {
  it.each(["pageswap", "pagereveal"])("handles a skipped native transition on %s", async (eventName) => {
    const listeners = loadScript();
    expect([...listeners.keys()].sort()).toEqual(["pagereveal", "pageswap", "unhandledrejection"]);
    const ready = Promise.reject(new DOMException("ViewTransition opt-in disabled", "InvalidStateError"));
    listeners.get(eventName)!({ viewTransition: { ready } });
    // Without a lifecycle handler this rejection surfaces as a browser pageerror.
    await new Promise((resolve) => setTimeout(resolve, 0));
    listeners.get(eventName)!({});
  });

  // A document transition skipped before pagereveal never reaches page code (event.viewTransition is
  // null), yet the browser still rejects its ready promise; only the rejection event can handle it.
  it("handles the rejection of a transition skipped before the page could observe it", () => {
    const preventDefault = vi.fn();
    loadScript().get("unhandledrejection")!({ reason: new DOMException("Transition was skipped", "AbortError"), preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
  });

  it("handles a native opt-in change before the page could observe the transition", () => {
    const preventDefault = vi.fn();
    loadScript().get("unhandledrejection")!({reason:new DOMException("Transition was aborted because of invalid state. ViewTransition opt-in disabled","InvalidStateError"),preventDefault});
    expect(preventDefault).toHaveBeenCalledOnce();
  });

  it.each([
    ["another abort", new DOMException("The user aborted a request.", "AbortError")],
    ["another DOMException", new DOMException("Transition was skipped", "InvalidStateError")],
    ["a plain error", new Error("Transition was skipped")],
    ["no reason", undefined],
  ])("leaves %s unhandled", (_label, reason) => {
    const preventDefault = vi.fn();
    loadScript().get("unhandledrejection")!({ reason, preventDefault });
    expect(preventDefault).not.toHaveBeenCalled();
  });
});
