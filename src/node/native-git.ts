import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactsStoreError } from "../errors.js";
import { classifyRefusal, DEFAULT_REFUSAL_PATTERNS, type RefusalPatterns } from "../refusal.js";
import { REPOSITORY_BRANCH, type RepositoryIdentity } from "../repository.js";
import type { GitObjectId } from "../snapshot.js";
import type { EncodedGitObject, GitTransport, PushOutcome, PushRequest, RemoteHeadObservation, TransportCredential } from "../transport.js";

const OBJECT_ID = /^[0-9a-f]{40}$/;

export interface NativeGitTransportOptions {
  /** Absolute path of the git executable; defaults to `git` on the inherited PATH. */
  gitPath?: string;
  /** Per-operation deadline in milliseconds. Default 120 s. */
  timeoutMs?: number;
  /** PEM bundle for HTTPS, e.g. a container CA. */
  caFile?: string;
  /** Parent of the per-push scratch repository. Defaults to the OS temp directory. */
  scratchDir?: string;
  /** Credentials closer than this to expiry are refused before sending. Default 10 s. */
  credentialSkewMs?: number;
  now?: () => number;
  refusalPatterns?: RefusalPatterns;
}

export type NativeGitTransport = GitTransport & { readonly id: "native-git" };

// git turns an HTTP 401 into a prompt for a username, which is disabled here.
const AUTH_FAILED = /\b(?:401|403)\b|could not read (?:Username|Password)|Authentication failed/;
const GATEWAY_ERROR = /returned error: (?:408|5\d\d)\b|\bHTTP (?:408|5\d\d)\b/;

interface RunResult { code: number | null; stdout: Buffer; stderr: string; timedOut: boolean }

/**
 * The reference transport for Node hosts. It writes the caller's objects
 * with the real `git` (checking every id it computes against the supplied
 * one), fetches the expected parent shallowly so only missing objects are
 * sent, and pushes without any force option. The credential is passed in the
 * environment (`GIT_CONFIG_*`), never on the command line, and no user or
 * system Git configuration is read.
 */
export function createNativeGitTransport(options: NativeGitTransportOptions = {}): NativeGitTransport {
  const gitPath = options.gitPath ?? "git";
  const timeoutMs = options.timeoutMs ?? 120_000;
  const skew = options.credentialSkewMs ?? 10_000;
  const now = options.now ?? Date.now;
  const patterns = options.refusalPatterns ?? DEFAULT_REFUSAL_PATTERNS;

  const environment = (home: string, credential: TransportCredential | null): NodeJS.ProcessEnv => {
    const config: Array<[string, string]> = [["credential.helper", ""], ["protocol.version", "2"], ["core.askPass", ""]];
    if (credential) config.push(["http.extraHeader", `Authorization: Bearer ${credential.token}`]);
    if (options.caFile) config.push(["http.sslCAInfo", options.caFile]);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: String(config.length),
      LANG: "C",
    };
    config.forEach(([key, value], index) => { env[`GIT_CONFIG_KEY_${index}`] = key; env[`GIT_CONFIG_VALUE_${index}`] = value; });
    return env;
  };

  const run = (args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: Uint8Array | string, signal?: AbortSignal) =>
    new Promise<RunResult>((resolve) => {
      const child = spawn(gitPath, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGKILL", ...(signal ? { signal } : {}) });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let timedOut = false;
      child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
      child.on("error", () => { timedOut = true; });
      child.on("close", (code, killSignal) => resolve({
        code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8"), timedOut: timedOut || killSignal !== null,
      }));
      child.stdin.on("error", () => {});
      child.stdin.end(input ?? "");
    });

  async function withScratch<T>(fn: (dir: string, home: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(options.scratchDir ?? tmpdir(), "zas-native-"));
    try {
      const home = join(dir, "home");
      await mkdir(home);
      return await fn(dir, home);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  const expired = (credential: TransportCredential) => {
    const at = Date.parse(credential.expiresAt);
    return !Number.isFinite(at) || at - skew <= now();
  };

  async function lsRemote(repository: RepositoryIdentity, credential: TransportCredential, cwd: string, home: string, signal?: AbortSignal):
    Promise<{ ok: true; observation: RemoteHeadObservation } | { ok: false; result: RunResult }> {
    const result = await run(["ls-remote", "--", repository.remote], cwd, environment(home, credential), undefined, signal);
    if (result.code !== 0) return { ok: false, result };
    const refs = new Map<string, GitObjectId>();
    for (const line of result.stdout.toString("utf8").split("\n")) {
      const match = /^([0-9a-f]{40})\t(\S+)$/.exec(line);
      if (match) refs.set(match[2]!, match[1]!);
    }
    const otherBranches = [...refs.keys()].some((name) => name.startsWith("refs/heads/") && name !== REPOSITORY_BRANCH);
    return { ok: true, observation: { head: refs.get(REPOSITORY_BRANCH) ?? null, expectedShape: !otherBranches } };
  }

  const refusalOf = (stderr: string) => classifyRefusal({ text: stderr, ...(AUTH_FAILED.test(stderr) ? { status: 401 } : {}) }, patterns);

  async function readRemoteHead(repository: RepositoryIdentity, credential: TransportCredential, signal?: AbortSignal): Promise<RemoteHeadObservation> {
    if (expired(credential)) throw new ArtifactsStoreError("credential-expired");
    return withScratch(async (dir, home) => {
      const listed = await lsRemote(repository, credential, dir, home, signal);
      if (listed.ok) return listed.observation;
      throw new ArtifactsStoreError(refusalOf(listed.result.stderr) === "credential" ? "credential-expired" : "transient");
    });
  }

  async function writeObjects(dir: string, env: NodeJS.ProcessEnv, objects: EncodedGitObject[]): Promise<void> {
    const blobs = objects.filter((object) => object.type === "blob");
    if (blobs.length > 0) {
      const files = join(dir, "blobs");
      await mkdir(files);
      const paths: string[] = [];
      for (let i = 0; i < blobs.length; i++) {
        const path = join(files, String(i));
        await writeFile(path, blobs[i]!.content);
        paths.push(path);
      }
      const result = await run(["hash-object", "-w", "--no-filters", "--stdin-paths"], join(dir, "repo"), env, `${paths.join("\n")}\n`);
      const ids = result.stdout.toString("utf8").trim().split("\n");
      if (result.code !== 0 || ids.some((id, index) => id !== blobs[index]!.id)) throw new ArtifactsStoreError("integrity", "native-blob-id-mismatch");
    }
    const trees = objects.filter((object) => object.type === "tree");
    if (trees.length > 0) {
      const chunks: Buffer[] = [];
      for (const tree of trees) {
        for (const entry of parseTree(tree.content)) {
          const type = entry.mode === "40000" ? "tree" : entry.mode === "160000" ? "commit" : "blob";
          chunks.push(Buffer.from(`${entry.mode} ${type} ${entry.id}\t`), Buffer.from(entry.name), Buffer.from([0]));
        }
        chunks.push(Buffer.from([0]));
      }
      const result = await run(["mktree", "-z", "--missing", "--batch"], join(dir, "repo"), env, Buffer.concat(chunks));
      const ids = result.stdout.toString("utf8").trim().split("\n");
      if (result.code !== 0 || ids.length !== trees.length || ids.some((id, index) => id !== trees[index]!.id)) {
        throw new ArtifactsStoreError("integrity", "native-tree-id-mismatch");
      }
    }
    for (const commit of objects.filter((object) => object.type === "commit")) {
      const result = await run(["hash-object", "-w", "-t", "commit", "--stdin"], join(dir, "repo"), env, commit.content);
      if (result.code !== 0 || result.stdout.toString("utf8").trim() !== commit.id) throw new ArtifactsStoreError("integrity", "native-commit-id-mismatch");
    }
  }

  async function push(request: PushRequest): Promise<PushOutcome> {
    if (request.expectedHead !== null && !OBJECT_ID.test(request.expectedHead)) throw new ArtifactsStoreError("invalid-input", "invalid-expected-head");
    if (!OBJECT_ID.test(request.intendedHead) || request.intendedHead === request.expectedHead) throw new ArtifactsStoreError("invalid-input", "invalid-intended-head");
    if (expired(request.credential)) return { kind: "refused", refusal: "credential", gitEffect: "none" };
    const objects: EncodedGitObject[] = [];
    for await (const object of request.objects) objects.push(object);

    return withScratch(async (dir, home) => {
      const env = environment(home, request.credential);
      const repo = join(dir, "repo");
      const init = await run(["init", "--quiet", "--bare", "--initial-branch=main", repo], dir, env);
      if (init.code !== 0) throw new Error("native-git-init-failed");

      const before = await lsRemote(request.repository, request.credential, repo, home, request.signal);
      if (!before.ok) return { kind: "refused", refusal: before.result.timedOut ? "other" : refusalOf(before.result.stderr), gitEffect: "none" };
      if (before.observation.head !== request.expectedHead) return { kind: "rejected-stale", remoteHead: before.observation.head };

      if (request.expectedHead !== null) {
        // A shallow fetch of the parent lets `git push` compute and send only missing objects.
        const fetched = await run(["fetch", "--quiet", "--depth=1", "--no-tags", "--", request.repository.remote, `+${REPOSITORY_BRANCH}:refs/zas/parent`], repo, env, undefined, request.signal);
        if (fetched.code !== 0) return { kind: "refused", refusal: refusalOf(fetched.stderr), gitEffect: "none" };
        const parent = await run(["rev-parse", "--verify", "refs/zas/parent"], repo, env);
        const fetchedHead = parent.stdout.toString("utf8").trim();
        if (fetchedHead !== request.expectedHead) return { kind: "rejected-stale", remoteHead: fetchedHead };
      }
      await writeObjects(dir, env, objects);
      // Checked before sending, because a failure during the push no longer proves that nothing was sent.
      const linked = await run(["rev-list", "--quiet", request.intendedHead, ...(request.expectedHead === null ? [] : ["--not", request.expectedHead])], repo, env);
      if (linked.code !== 0) return { kind: "refused", refusal: "other", gitEffect: "none" };

      const pushed = await run(["push", "--porcelain", "--no-verify", "--", request.repository.remote, `${request.intendedHead}:${REPOSITORY_BRANCH}`], repo, env, undefined, request.signal);
      const status = parsePorcelain(pushed.stdout.toString("utf8"), REPOSITORY_BRANCH);
      if (pushed.code === 0 && status && (status.flag === " " || status.flag === "*")) return { kind: "accepted", head: request.intendedHead };
      if (pushed.timedOut) return { kind: "uncertain", reason: "timeout" };
      const after = await lsRemote(request.repository, request.credential, repo, home, request.signal);
      if (!after.ok) return { kind: "uncertain", reason: "network" };
      if (after.observation.head === request.intendedHead) return { kind: "accepted", head: request.intendedHead };
      if (after.observation.head !== request.expectedHead) return { kind: "rejected-stale", remoteHead: after.observation.head };
      // An unchanged head alone proves nothing: a push whose connection was lost may still land.
      if (!explicitRefusal(status, pushed.stderr)) return { kind: "uncertain", reason: GATEWAY_ERROR.test(pushed.stderr) ? "malformed-response" : "network" };
      return { kind: "refused", refusal: refusalOf(`${pushed.stderr}\n${status?.summary ?? ""}`), gitEffect: "none" };
    });
  }

  return { id: "native-git", readRemoteHead, push };
}

/** True only when the remote answered: it rejected the ref, or its HTTP status says that it did not take the request. */
function explicitRefusal(status: { flag: string; summary: string } | null, stderr: string): boolean {
  if (GATEWAY_ERROR.test(stderr)) return false;
  // `[remote failure]` is git's word for a missing answer.
  if (status?.flag === "!" && !status.summary.startsWith("[remote failure]")) return true;
  return /returned error: 4\d\d\b|\bHTTP 4\d\d\b/.test(stderr) || AUTH_FAILED.test(stderr);
}

function parsePorcelain(output: string, ref: string): { flag: string; summary: string } | null {
  for (const line of output.split("\n")) {
    const parts = line.split("\t");
    if (parts.length >= 3 && parts[1]!.endsWith(`:${ref}`)) return { flag: parts[0]!, summary: parts.slice(2).join("\t") };
  }
  return null;
}

function parseTree(content: Uint8Array): Array<{ mode: string; name: Uint8Array; id: GitObjectId }> {
  const entries: Array<{ mode: string; name: Uint8Array; id: GitObjectId }> = [];
  let offset = 0;
  while (offset < content.length) {
    const space = content.indexOf(0x20, offset);
    const nul = content.indexOf(0x00, space);
    if (space === -1 || nul === -1 || nul + 21 > content.length) throw new ArtifactsStoreError("integrity", "malformed-tree");
    const mode = new TextDecoder().decode(content.subarray(offset, space));
    const id = Buffer.from(content.subarray(nul + 1, nul + 21)).toString("hex");
    entries.push({ mode, name: content.subarray(space + 1, nul), id });
    offset = nul + 21;
  }
  return entries;
}
