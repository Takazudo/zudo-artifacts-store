import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGitSandbox, type GitSandbox } from "../support/git.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const fixture = join(root, "test/fixtures/worker");

async function freePort(): Promise<number> {
  return new Promise((done) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
}

/**
 * Runs the built package inside workerd (wrangler dev) against the local
 * Artifacts simulator: no account, no credentials, no network beyond loopback.
 */
describe("Worker consumer on the local Artifacts simulator", () => {
  let sandbox: GitSandbox;
  let child: ChildProcess;
  let base: string;

  beforeAll(async () => {
    sandbox = createGitSandbox();
    const port = await freePort();
    child = spawn(join(root, "node_modules/.bin/wrangler"), [
      "dev", "--port", String(port), "--ip", "127.0.0.1", "--inspector-port", String(await freePort()),
      "--persist-to", join(sandbox.root, "state"), "--show-interactive-dev-session=false", "--log-level", "warn",
    ], { cwd: fixture, env: { ...sandbox.env, PATH: process.env.PATH, WRANGLER_SEND_METRICS: "false", CI: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 60_000;
    for (;;) {
      try {
        if ((await fetch(`${base}/`)).status === 404) break;
      } catch { /* not ready yet */ }
      if (Date.now() > deadline || child.exitCode !== null) throw new Error("wrangler dev did not start");
      await new Promise((r) => setTimeout(r, 250));
    }
  }, 90_000);

  afterAll(() => {
    child?.kill("SIGTERM");
    sandbox?.dispose();
  });

  it("commits, recovers a lost response, reads back, and leaves a history real git verifies", async () => {
    const response = await fetch(`${base}/scenario?name=worker-fixture-${Date.now()}`);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const result = JSON.parse(text);
    expect(result.unborn).toBeNull();
    expect(result.absent).toBe("absent");
    expect(result.results).toEqual(["committed", "unknown", "committed", "committed", true, "committed"]);
    expect(result.head).toBe(result.commits[3]);
    expect(result.readBack).toEqual([true, true]);
    // The edited README, the root tree and the commit; the change set also rebuilds one directory.
    expect(result.sent[1].sort()).toEqual(["blob", "commit", "tree"]);
    expect(result.sent[3].sort()).toEqual(["blob", "commit", "tree", "tree"]);
    expect(result.walk.complete).toBe(true);
    expect(result.walk.commits.map((c: { id: string }) => c.id)).toEqual(result.commits.slice(1).reverse());
    expect(result.walk.commits[0]).toMatchObject({
      message: "保存 4", author: { name: "Checkpoint Writer", email: "writer@users.noreply.invalid", timestamp: 1766102400 },
      trailers: [{ key: "App-Version", value: "4" }, { key: "Zas-Operation", value: "op-4" }, { key: "Zas-Changes" }],
    });

    const clone = join(sandbox.root, "clone");
    await sandbox.gitAsync(["-c", `http.extraHeader=Authorization: Bearer ${result.readToken}`, "clone", "--quiet", result.remote, clone]);
    sandbox.git(["fsck", "--strict", "--no-dangling"], { cwd: clone });
    expect(sandbox.git(["log", "--format=%H", "HEAD"], { cwd: clone }).split("\n")).toEqual([...result.commits].reverse());
    expect(sandbox.git(["show", "HEAD:ノート/一.md"], { cwd: clone })).toBe("一 (編集)");
    expect(sandbox.git(["-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", "HEAD"], { cwd: clone }).split("\n")).toEqual([".zudo-artifacts/assets.json", "ノート/一.md", "ノート/二.md"]);
    expect(sandbox.git(["show", "HEAD:.zudo-artifacts/assets.json"], { cwd: clone })).toContain("図.png");
  }, 60_000);
});
