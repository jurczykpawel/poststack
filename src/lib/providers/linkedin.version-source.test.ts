import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LINKEDIN_API_VERSION } from "./linkedin";

const dir = __dirname;

it("LinkedIn API version literal lives only in its definition (linkedin.ts)", () => {
  const offenders = readdirSync(dir)
    .filter((f) => /\.tsx?$/.test(f) && f !== "linkedin.ts" && f !== "linkedin.version-source.test.ts")
    .filter((f) => readFileSync(join(dir, f), "utf8").includes(LINKEDIN_API_VERSION));
  expect(offenders).toEqual([]);
});

it("linkedin.ts defines the version once and the REST headers use the constant", () => {
  const src = readFileSync(join(dir, "linkedin.ts"), "utf8");
  expect(src.split(LINKEDIN_API_VERSION).length - 1).toBe(1);
  expect(src).toContain(`"LinkedIn-Version": LINKEDIN_API_VERSION`);
});

it.each([
  ["202610", "202612", "false"],
  ["202603", "202612", "true"],
  ["202610", "202707", "true"],
  ["202604", "202612", "false"],
  ["202604", "202701", "true"],
  ["202603", "202704", "true"],
  ["invalid", "202612", null],
  ["202613", "202612", null],
])("LinkedIn reminder for %s in %s returns %s", (version, today, expected) => {
  const workflow = readFileSync(".github/workflows/linkedin-api-version-check.yml", "utf8");
  const script = workflow.split("run: |\n")[1].split("\n      - ")[0];
  const root = mkdtempSync(join(tmpdir(), "linkedin-reminder-"));
  try {
    const output = join(root, "output");
    writeFileSync(output, "");
    mkdirSync(join(root, "src/lib/providers"), { recursive: true });
    writeFileSync(join(root, "src/lib/providers/linkedin.ts"), `export const LINKEDIN_API_VERSION = "${version}";\n`);
    const result = spawnSync("bash", ["-eo", "pipefail", "-c", script.replace("$(date -u +%Y%m)", today)], {
      cwd: root,
      env: { ...process.env, GITHUB_OUTPUT: output },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(expected === null ? 1 : 0);
    if (expected !== null) expect(readFileSync(output, "utf8")).toContain(`due=${expected}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
