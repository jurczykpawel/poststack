import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { databaseNameFromUrl, quoteDatabaseName } from "../e2e/database-name";

const workflowDirectory = join(process.cwd(), ".github", "workflows");
const workflows = Object.fromEntries(
  readdirSync(workflowDirectory)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .map((name) => [name, readFileSync(join(workflowDirectory, name), "utf8")]),
);
const dockerfiles = ["docker/Dockerfile", "docker/Dockerfile.worker"]
  .map((path) => readFileSync(join(process.cwd(), path), "utf8"));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("CI release gates", () => {
  const deploySecretNames = ["HOST", "PORT", "USER", "SSH_KEY", "KNOWN_HOSTS"];
  const telegramSecrets = ["LIVE_TG_BOT_TOKEN", "LIVE_TG_CHAT_ID"];
  const testDeploySecrets = deploySecretNames.map((suffix) => `DEPLOY_TEST_${suffix}`);
  const prodDeploySecrets = deploySecretNames.map((suffix) => `DEPLOY_${suffix}`);

  it.each([
    ["live-telegram", "live-telegram.yml", telegramSecrets],
    ["deploy-test", "deploy-release.yml", testDeploySecrets],
    ["deploy-prod", "deploy-release.yml", prodDeploySecrets],
  ] as const)("passes only the named secrets for %s", (job, workflow, names) => {
    const source = workflows["release.yml"].split(`\n  ${job}:\n`)[1]?.split(/\n {2}[\w-]+:\n/)[0];
    expect(source).toContain(`uses: ./.github/workflows/${workflow}`);
    const block = source?.match(/^ {4}secrets:\n((?: {6}[^\n]+\n)+)/m)?.[1]?.trim();
    expect(block?.split("\n").map((line) => line.trim())).toEqual(
      names.map((name) => `${name}: \${{ secrets.${name} }}`),
    );
  });

  it.each([
    ["live-telegram.yml", telegramSecrets],
    ["deploy-release.yml", [...testDeploySecrets, ...prodDeploySecrets]],
  ] as const)("%s declares its workflow call secrets", (workflow, names) => {
    const call = workflows[workflow].split("\n  workflow_call:\n")[1]?.split(/\n\S/)[0];
    const block = call?.match(/^ {4}secrets:\n((?: {6}[^\n]+\n)+)/m)?.[1]?.trim();
    expect(block?.split("\n").map((line) => line.trim())).toEqual(
      names.flatMap((name) => [`${name}:`, "required: false"]),
    );
  });

  it("pins every third-party action to an immutable commit", () => {
    for (const [name, source] of Object.entries(workflows)) {
      const actions = [...source.matchAll(/\buses:\s*([^\s#]+)/g)].map((match) => match[1]);
      for (const action of actions) {
        if (action.startsWith("./")) {
          expect(action).toMatch(/^\.\/\.github\/workflows\/[a-z0-9-]+\.yml$/);
          expect(workflows[action.slice("./.github/workflows/".length)]).toBeDefined();
          continue;
        }
        expect(action, `${name}: ${action}`).toMatch(/^[^@]+@[0-9a-f]{40}$/);
      }
    }
  });

  it("pins workflow services and Docker base images to immutable digests", () => {
    for (const [name, source] of Object.entries(workflows)) {
      const serviceImages = [...source.matchAll(/^\s+image:\s*([^\s#]+)/gm)]
        .map((match) => match[1]);
      for (const image of serviceImages) {
        expect(image, `${name}: ${image}`).toMatch(/@sha256:[0-9a-f]{64}$/);
      }
    }

    for (const source of dockerfiles) {
      const stages = new Set<string>();
      const fromLines = [...source.matchAll(/^FROM\s+([^\s]+)(?:\s+AS\s+([^\s]+))?/gim)];
      expect(fromLines.length).toBeGreaterThan(0);
      for (const [, image, alias] of fromLines) {
        const isLocalStage = stages.has(image);
        if (alias) stages.add(alias);
        if (isLocalStage || image === "scratch") continue;
        expect(image).toMatch(/@sha256:[0-9a-f]{64}$/);
      }
    }

    expect(workflows["security.yml"]).toMatch(
      /ghcr\.io\/trufflesecurity\/trufflehog@sha256:[0-9a-f]{64}/,
    );
    expect(workflows["security.yml"]).not.toContain("trufflehog:latest");
  });

  it("makes dependency and browser checks blocking", () => {
    const source = workflows["tests.yml"];
    expect(source).toContain("npm audit --omit=dev --audit-level=moderate");
    expect(source).toContain("node --test scripts/ci/audit-dependencies.node-test.mjs");
    expect(source).toContain("node scripts/ci/audit-dependencies.mjs high");
    expect(source).toMatch(/npx -y npm@\d+\.\d+\.\d+ audit signatures/);
    expect(source).toContain("npm --prefix landing ci");
    expect(source).toContain("node scripts/ci/audit-dependencies.mjs moderate landing");
    expect(source).toMatch(/npx -y npm@\d+\.\d+\.\d+ --prefix landing audit signatures/);
    expect(source).toContain("npx playwright test");
    expect(source).not.toMatch(/(?:npm (?:--prefix landing )?audit|node scripts\/ci\/audit-dependencies\.mjs)[^\n]*\|\| true/);
  });

  it("runs the whole parallel test gate without secrets or write access", () => {
    const tests = workflows["tests.yml"];
    expect(tests).not.toMatch(/\bsecrets(?:\.|\[|:)|pull_request_target|id-token/);
    expect(tests.match(/permissions:\n(?: +[^\n]+\n)+/g)).toEqual(["permissions:\n  contents: read\n"]);
    expect(tests.match(/persist-credentials: false/g)?.length).toBe(tests.match(/actions\/checkout@/g)?.length);
    const { "test:e2e": e2e } = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")).scripts;
    expect(e2e).toBe("playwright test && playwright test -c playwright.tiktok.config.ts");
    for (const [, total] of tests.matchAll(/--shard=\d\/(\d)/g)) expect(total).toBe("4");
    for (const args of ["--shard=1/4", "--shard=2/4", "--shard=3/4", "--shard=4/4", "-c playwright.tiktok.config.ts"]) {
      expect(tests).toContain(`args: "${args}"`);
    }
    expect(tests).toContain("shard: [1, 2, 3]");
    expect(tests).toContain("--shard=${{ matrix.shard }}/3");
    expect(workflows["ci.yml"]).toContain("uses: ./.github/workflows/tests.yml");
    expect(workflows["release.yml"]).toMatch(/\n {2}verify:\n(?: {4}[^\n]+\n)+? {4}uses: \.\/\.github\/workflows\/tests\.yml\n/);
    expect(workflows["ci.yml"]).toMatch(/needs: tests\n {4}if: always\(\)[\s\S]+test "\$RESULT" = success/);
  });

  it("keeps the job token out of every checkout and the Bun cache out of every job", () => {
    for (const [name, source] of Object.entries(workflows)) {
      const count = (pattern: RegExp) => source.match(pattern)?.length ?? 0;
      expect(count(/persist-credentials: false/g), name).toBe(count(/actions\/checkout@/g));
      expect(count(/no-cache: true/g), name).toBe(count(/oven-sh\/setup-bun@/g));
    }
  });

  it("lets CI isolate browser tests on its own database", async () => {
    vi.stubEnv("E2E_DATABASE_URL", "postgresql://ci/isolated_e2e");
    vi.stubEnv("E2E_ADMIN_DATABASE_URL", "postgresql://ci/admin");

    const env = await import("../e2e/env");

    expect(env.E2E_DATABASE_URL).toBe("postgresql://ci/isolated_e2e");
    expect(env.E2E_ADMIN_DATABASE_URL).toBe("postgresql://ci/admin");
    expect(databaseNameFromUrl(env.E2E_DATABASE_URL)).toBe("isolated_e2e");
    expect(quoteDatabaseName("isolated_e2e")).toBe('"isolated_e2e"');
  });

  it("rejects unsafe database identifiers in the browser-test setup", () => {
    expect(() => databaseNameFromUrl("postgresql://ci/invalid-name")).toThrow();
    expect(() => databaseNameFromUrl("postgresql://ci/%22%3BDROP%20DATABASE%20prod%3B--")).toThrow();
    expect(() => databaseNameFromUrl("postgresql://ci/prod")).toThrow();
    expect(() => databaseNameFromUrl("postgresql://ci/poststack_test")).toThrow();
    expect(() => quoteDatabaseName('bad"name')).toThrow();
  });
});
