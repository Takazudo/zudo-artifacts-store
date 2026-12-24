import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** An environment with no user or system Git configuration and no prompts. */
export function isolatedGitEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    LANG: "C.UTF-8",
  };
}

export interface GitSandbox {
  root: string;
  env: NodeJS.ProcessEnv;
  git(args: string[], options?: { cwd?: string; input?: string | Uint8Array; env?: NodeJS.ProcessEnv }): string;
  gitBytes(args: string[], options?: { cwd?: string; input?: string | Uint8Array }): Buffer;
  /** Asynchronous, for commands that talk to the in-process HTTP backend. */
  gitAsync(args: string[], options?: { cwd?: string }): Promise<string>;
  dispose(): void;
}

export function createGitSandbox(): GitSandbox {
  const root = mkdtempSync(join(tmpdir(), "zas-git-"));
  const home = join(root, "home");
  mkdirSync(home);
  const env = isolatedGitEnv(home);
  const gitBytes: GitSandbox["gitBytes"] = (args, options = {}) => execFileSync("git", args, {
    cwd: options.cwd ?? root,
    env,
    input: options.input,
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return {
    root,
    env,
    gitBytes,
    gitAsync: (args, options = {}) => new Promise((resolve, reject) => {
      execFile("git", args, { cwd: options.cwd ?? root, env, maxBuffer: 512 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stderr }));
        else resolve(String(stdout).trimEnd());
      });
    }),
    git: (args, options = {}) => execFileSync("git", args, {
      cwd: options.cwd ?? root,
      env: { ...env, ...options.env },
      input: options.input,
      encoding: "utf8",
      maxBuffer: 512 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    }).trimEnd(),
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

export interface HttpBackend {
  url(repository: string): string;
  /** Creates a bare repository with `main` as its default branch. */
  createRepository(name: string): string;
  token: string;
  requests: Array<{ method: string; path: string }>;
  /** Replaces the next response for a path suffix. Used for fault injection over real HTTP. */
  intercept?: ((request: { method: string; path: string }) => "drop-response" | "land-later" | { status: number; body: string; headers?: Record<string, string> } | null) | undefined;
  /** The requests held back by `land-later`: each one reaches git when it is called. */
  delayed: Array<() => Promise<void>>;
  close(): Promise<void>;
}

/**
 * Serves bare repositories under `sandbox.root/remotes` through the real
 * `git http-backend` CGI on a loopback port, with Bearer token auth.
 */
export async function startHttpBackend(sandbox: GitSandbox, token = "test-token"): Promise<HttpBackend> {
  const projectRoot = join(sandbox.root, "remotes");
  mkdirSync(projectRoot, { recursive: true });
  const backend: HttpBackend = {
    token,
    requests: [],
    delayed: [],
    url: (name) => `http://127.0.0.1:${(server.address() as AddressInfo).port}/git/${name}.git`,
    createRepository(name) {
      const dir = join(projectRoot, `${name}.git`);
      sandbox.git(["init", "--bare", "--quiet", "--initial-branch=main", dir]);
      sandbox.git(["config", "http.receivepack", "true"], { cwd: dir });
      sandbox.git(["config", "receive.fsckObjects", "true"], { cwd: dir });
      return dir;
    },
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname.replace(/^\/git/, "");
    backend.requests.push({ method: request.method ?? "GET", path });
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401, { "www-authenticate": "Basic realm=\"test\"" }).end("authentication required");
      request.resume();
      return;
    }
    const intercepted = backend.intercept?.({ method: request.method ?? "GET", path });
    if (intercepted && typeof intercepted !== "string") {
      request.resume();
      response.writeHead(intercepted.status, { "content-type": "text/plain", ...intercepted.headers }).end(intercepted.body);
      return;
    }
    const start = () => spawn("git", ["http-backend"], {
      env: {
        ...sandbox.env,
        GIT_PROJECT_ROOT: projectRoot,
        GIT_HTTP_EXPORT_ALL: "1",
        REQUEST_METHOD: request.method ?? "GET",
        PATH_INFO: path,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        REMOTE_USER: "writer",
        REMOTE_ADDR: "127.0.0.1",
        GIT_HTTP_MAX_REQUEST_BUFFER: "1000M",
      },
    });
    if (intercepted === "land-later") {
      const body: Buffer[] = [];
      request.on("data", (chunk: Buffer) => body.push(chunk));
      request.on("end", () => {
        backend.delayed.push(() => new Promise((resolve) => {
          const late = start();
          late.stdout.resume();
          late.on("close", () => resolve());
          late.stdin.end(Buffer.concat(body));
        }));
        response.socket?.destroy();
      });
      return;
    }
    const child = start();
    request.pipe(child.stdin);
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("close", () => {
      if (intercepted === "drop-response") { response.socket?.destroy(); return; }
      const output = Buffer.concat(chunks);
      const split = output.indexOf("\r\n\r\n");
      const headerText = output.subarray(0, split).toString("latin1");
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of headerText.split("\r\n")) {
        const colon = line.indexOf(":");
        const name = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        if (name === "status") status = Number.parseInt(value, 10);
        else headers[name] = value;
      }
      response.writeHead(status, headers).end(output.subarray(split + 4));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return backend;
}
