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
    fetch: send, URL, Headers, HTMLFormElement: { prototype: { submit } }, document,
  };
  runInNewContext(readFileSync("src/server/ui/static/dashboard-session.js", "utf8"), { window, document });
  const form = { getAttribute: (name: string) => name === "method" ? "post" : "/compose", setAttribute: vi.fn(), append: vi.fn() };
  const click = () => listeners.submit({ target: form, defaultPrevented: false, preventDefault: vi.fn() });
  const settle = () => new Promise(resolve => setTimeout(resolve));
  click();
  click();
  expect(send).toHaveBeenCalledTimes(1);
  answers[0]();
  await settle();
  expect(submit).toHaveBeenCalledTimes(refused ? 0 : 1);
  if (!refused) return;
  click();
  expect(send).toHaveBeenCalledTimes(2);
});
