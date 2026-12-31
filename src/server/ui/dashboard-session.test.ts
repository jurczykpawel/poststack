import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

it.each([false, true])("restores document visibility on pageshow (persisted=%s)", persisted => {
  const window = new EventTarget();
  const document = { documentElement: { style: { visibility: "" } } };
  const reload = vi.fn(() => document.documentElement.style.visibility);
  Object.assign(window, { location: { reload }, localStorage: { removeItem: vi.fn() } });
  runInNewContext(readFileSync("src/server/ui/static/dashboard-session.js", "utf8"), { window, document });
  window.dispatchEvent(new Event("pagehide"));
  expect(document.documentElement.style.visibility).toBe("hidden");
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
  expect(document.documentElement.style.visibility).toBe("");
  expect(reload).toHaveBeenCalledTimes(persisted ? 1 : 0);
  if (persisted) expect(reload).toHaveReturnedWith("");
});

it.each([false, true])("checks a plain form once while waiting for the answer (refused=%s)", async refused => {
  const listeners: Record<string, (event: unknown) => void> = {};
  const answers: Array<() => void> = [];
  const send = vi.fn(() => new Promise(resolve => answers.push(() => resolve(new Response(null, { headers: refused ? { "X-PS-Account-Changed": "1" } : {} })))));
  const submit = vi.fn();
  const document = { getElementById: () => ({ open: true }), querySelector: () => ({ content: "user.workspace" }) };
  const window = {
    addEventListener: (type: string, listener: (event: unknown) => void) => { listeners[type] = listener; },
    localStorage: { removeItem: vi.fn() }, location: { href: "http://app.test/compose", origin: "http://app.test" },
    fetch: send, URL, Headers, CustomEvent, HTMLFormElement: { prototype: { submit } }, document,
  };
  runInNewContext(readFileSync("src/server/ui/static/dashboard-session.js", "utf8"), { window, document });
  const form = { getAttribute: (name: string) => name === "method" ? "post" : "/compose", setAttribute: vi.fn(), append: vi.fn(), dispatchEvent: vi.fn() };
  const click = () => listeners.submit({ target: form, defaultPrevented: false, preventDefault: vi.fn() });
  const settle = () => new Promise(resolve => setTimeout(resolve));
  click();
  click();
  expect(send).toHaveBeenCalledTimes(1);
  answers[0]();
  await settle();
  expect(submit).toHaveBeenCalledTimes(refused ? 0 : 1);
  expect(form.dispatchEvent).toHaveBeenCalledTimes(refused ? 1 : 0);
  if (!refused) return;
  click();
  expect(send).toHaveBeenCalledTimes(2);
});

function loadPage(stored: unknown) {
  const listeners: Record<string, () => void> = {};
  const history = {
    state: stored,
    pushState: vi.fn((state: unknown) => { history.state = state; }),
    replaceState: vi.fn((state: unknown) => { history.state = state; }),
  };
  const original = { ...history };
  const window = {
    addEventListener: (type: string, listener: () => void) => { listeners[type] = listener; },
    localStorage: { removeItem: vi.fn() }, location: { pathname: "/rules", search: "?page=2", replace: vi.fn() },
    stop: vi.fn(), history,
  };
  const document = { querySelector: () => ({ content: "user.current" }) };
  Object.assign(window, { document });
  runInNewContext(readFileSync("src/server/ui/static/dashboard-session.js", "utf8"), { window, document });
  return { listeners, history, original, window };
}

it("loads the page afresh for a history entry shown to another account", () => {
  const { window, original } = loadPage({ psAccount: "user.other" });
  expect(window.stop).toHaveBeenCalledTimes(1);
  expect(original.replaceState).toHaveBeenCalledWith(null, "");
  expect(window.location.replace).toHaveBeenCalledWith("/rules?page=2");
});

it.each([null, { htmx: true }, { psAccount: "user.current" }])("keeps the page and marks the entry (state=%j)", stored => {
  const { window, history, listeners } = loadPage(stored);
  const mark = { psAccount: "user.current" };
  expect(window.stop).not.toHaveBeenCalled();
  expect(window.location.replace).not.toHaveBeenCalled();
  expect(history.state).toEqual({ ...stored, ...mark });
  history.pushState({ htmx: true });
  expect(history.state).toEqual({ htmx: true, ...mark });
  history.replaceState(null);
  expect(history.state).toEqual(mark);
  for (const event of ["hashchange", "popstate"]) {
    history.state = null;
    listeners[event]();
    expect(history.state).toEqual(mark);
  }
});

it.each(["Account-Changed", "Session-Expired"])("sets the default action for %s", async kind => {
  const buttons = [{ autofocus: false }, { autofocus: false }];
  const dialog = { setAttribute: vi.fn(), querySelectorAll: () => buttons, set innerHTML(markup: string) {
    [...markup.matchAll(/<button([^>]*)>/g)].forEach(([_, attrs], i) => { buttons[i]!.autofocus = attrs!.includes("autofocus"); });
  }, showModal: vi.fn() };
  const document = { getElementById: () => null, createElement: () => dialog, body: { append: vi.fn() } };
  const window = {
    addEventListener: vi.fn(), document,
    fetch: async (_url: string) => new Response(null, { headers: { [`X-PS-${kind}`]: "1" } }),
  };
  runInNewContext(readFileSync("src/server/ui/static/dashboard-session.js", "utf8"), { window, document });
  await window.fetch("/session/check");
  expect(buttons.map(b => b.autofocus)).toEqual(kind === "Account-Changed" ? [true, false] : [false, true]);
});
