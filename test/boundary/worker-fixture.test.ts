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

  it("delivers, reconciles a lost response, and leaves a history real git verifies", async () => {
    const response = await fetch(`${base}/scenario?name=worker-fixture-${Date.now()}`);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const result = JSON.parse(text);
    expect(result.actions).toEqual(["delivered", "unknown", "reconciled-present"]);
    expect(result.head).toBe(result.receipts[2].commit);
    expect(result.storedHead).toBe(result.head);
    expect(result.receipts[2].recovered).toBe(true);
    // The second batch only sends what changed: the edited README blob, the root tree and the commit.
    expect(result.sent[1].sort()).toEqual(["blob", "commit", "tree"]);

    const clone = join(sandbox.root, "clone");
    await sandbox.gitAsync(["-c", `http.extraHeader=Authorization: Bearer ${result.readToken}`, "clone", "--quiet", result.remote, clone]);
    sandbox.git(["fsck", "--strict", "--no-dangling"], { cwd: clone });
    expect(sandbox.git(["log", "--format=%H", "HEAD"], { cwd: clone }).split("\n")).toEqual(result.receipts.map((r: { commit: string }) => r.commit).reverse());
    expect(sandbox.git(["log", "-1", "--format=%B", "HEAD"], { cwd: clone })).toContain("Zas-Operation: op-3");
    expect(sandbox.git(["show", "HEAD:ノート/二.md"], { cwd: clone })).toBe("二");
    expect(sandbox.git(["show", "HEAD:.zudo-artifacts/assets.json"], { cwd: clone })).toContain("図.png");
  }, 60_000);
});
