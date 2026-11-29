import { describe, expect, it } from "vitest";
import { formErrorText } from "./form-error";

const body = (...messages: string[]) => ({ error: { message: "Invalid request data", details: messages.map((message) => ({ path: "x", message })) } });

describe("formErrorText", () => {
  it("joins field messages as separate sentences without doubled periods", () => {
    expect(formErrorText(body("Enter a valid email address", "Password must be 8–1024 characters.", "Accept the Terms"), "Failed"))
      .toBe("Enter a valid email address. Password must be 8–1024 characters. Accept the Terms.");
  });

  it("never glues lower-case fragments into one run-on line", () => {
    expect(formErrorText(body("enter at least one keyword", "Enter the reply text."), "Failed"))
      .toBe("Enter at least one keyword. Enter the reply text.");
  });

  it("falls back to the envelope message, then to the fallback", () => {
    expect(formErrorText({ error: { message: "Brand not found" } }, "Failed")).toBe("Brand not found");
    expect(formErrorText({}, "Failed")).toBe("Failed");
  });
});
