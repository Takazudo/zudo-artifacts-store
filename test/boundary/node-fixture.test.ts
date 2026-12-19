import { execFile } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGitSandbox, startHttpBackend, type GitSandbox, type HttpBackend } from "../support/git.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("Node consumer of the built entries", () => {
  let sandbox: GitSandbox;
  let backend: HttpBackend;
  beforeAll(async () => { sandbox = createGitSandbox(); backend = await startHttpBackend(sandbox); });
  afterAll(async () => { await backend.close(); sandbox.dispose(); });

  it("delivers the same history with identical commit ids through both transports", async () => {
    backend.createRepository("native");
    backend.createRepository("http");
    const output = await new Promise<string>((done, fail) => {
      execFile(process.execPath, [join(root, "test/fixtures/node/consumer.mjs"), backend.url("native"), backend.url("http")], {
        env: { ...sandbox.env, PATH: process.env.PATH, FIXTURE_TOKEN: backend.token },
      }, (error, stdout, stderr) => (error ? fail(new Error(`${error.message}\n${stderr}`)) : done(stdout)));
    });
    const { native, http } = JSON.parse(output) as { native: string[]; http: string[] };
    expect(native.every((id) => /^[0-9a-f]{40}$/.test(id))).toBe(true);
    expect(http).toEqual(native);
    for (const name of ["native", "http"]) {
      const clone = join(sandbox.root, `clone-${name}`);
      await sandbox.gitAsync(["-c", `http.extraHeader=Authorization: Bearer ${backend.token}`, "clone", "--quiet", backend.url(name), clone]);
      sandbox.git(["fsck", "--strict", "--no-dangling"], { cwd: clone });
      expect(sandbox.git(["rev-list", "HEAD"], { cwd: clone }).split("\n")).toEqual([...native].reverse());
      expect(sandbox.git(["-c", "core.quotePath=false", "diff", "--name-status", "HEAD~1", "HEAD"], { cwd: clone })).toBe("D\tフォルダ/a.md");
    }
  }, 60_000);
});
