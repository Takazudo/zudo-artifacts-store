import { parseCommitHeader } from "../git/commit.js";
import { hashObject } from "../git/objects.js";
import { concatBytes, FLUSH_PKT, parsePktLines, pktLine, pktText } from "../git/pkt-line.js";
import { createSha1, toHex } from "../hash.js";
import type { RemoteObjectReader, RemoteTreeEntry } from "../repository-binding.js";
import { REPOSITORY_BRANCH, type RepositoryIdentity } from "../repository.js";
import type { GitObjectId } from "../snapshot.js";
import type { EncodedGitObject, TransportCredential } from "../transport.js";
import { inflateZlib } from "./inflate.js";

const ZERO = "0".repeat(40);
const TYPES: Record<number, EncodedGitObject["type"]> = { 1: "commit", 2: "tree", 3: "blob" };
const encoder = new TextEncoder();

/**
 * One scripted fault for the next receive-pack request.
 * - `capacity-repository` / `capacity-account`: refuse with provider-like text, head unchanged
 * - `drop-response`: apply the push, then fail the HTTP exchange (lost response)
 * - `truncate-response`: apply the push, then return half of the report
 * - `move-head`: before applying, move the branch to `head` as another writer would
 * - `server-error`: answer 500 without applying
 * - `refuse-text`: refuse the ref update with the given `ng` reason, head unchanged
 */
export type MemoryRemoteFault =
  | { kind: "capacity-repository" }
  | { kind: "capacity-account" }
  | { kind: "drop-response" }
  | { kind: "truncate-response" }
  | { kind: "move-head"; head: GitObjectId }
  | { kind: "server-error" }
  | { kind: "refuse-text"; text: string };

interface Repo {
  refs: Map<string, GitObjectId>;
  objects: Map<GitObjectId, EncodedGitObject>;
  pushes: number;
}

export interface MemoryGitRemote {
  /** A `fetch` that serves the smart HTTP receive-pack endpoints of every repository. */
  fetch: typeof fetch;
  /** Read access to stored objects, shaped like the binding reader. */
  reader: RemoteObjectReader;
  createRepository(namespace: string, name: string): RepositoryIdentity;
  issueCredential(ttlMs?: number): TransportCredential;
  revokeCredential(token: string): void;
  head(name: string): GitObjectId | null;
  refs(name: string): ReadonlyMap<string, GitObjectId>;
  object(name: string, id: GitObjectId): EncodedGitObject | undefined;
  /** Number of receive-pack POSTs that reached the repository. */
  pushCount(name: string): number;
  /** Sets the branch directly, as an out-of-band writer would. The objects must exist. */
  setHead(name: string, head: GitObjectId | null): void;
  /** Adds an object directly, e.g. a commit written by another writer. */
  putObject(name: string, object: EncodedGitObject): void;
  /** Queues faults for the next receive-pack requests, in order. */
  inject(...faults: MemoryRemoteFault[]): void;
  /** Requests seen, for asserting what was (not) sent. */
  requests: Array<{ method: string; repository: string; service: string }>;
}

export interface MemoryGitRemoteOptions {
  origin?: string;
  now?: () => number;
}

/**
 * A `Request` built by another realm or another copy of the Fetch API (for
 * example a Workers runtime simulator handing a `Request` to a test `fetch`)
 * fails this realm's `Request` brand check, so it is copied field by field.
 */
interface RequestLike {
  url: string;
  method: string;
  headers: { forEach(callback: (value: string, key: string) => void): void };
  signal?: AbortSignal | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}

function isRequestLike(input: unknown): input is RequestLike {
  return typeof input === "object" && input !== null && !(input instanceof URL)
    && typeof (input as RequestLike).url === "string" && typeof (input as RequestLike).method === "string";
}

async function toRequest(input: RequestInfo | URL, init?: RequestInit): Promise<Request> {
  const { signal: _signal, ...rest } = init ?? {};
  if (input instanceof Request || !isRequestLike(input)) return new Request(input, rest);
  const foreign: RequestLike = input;
  const method = init?.method ?? foreign.method;
  const headers = new Headers();
  foreign.headers.forEach((value, key) => headers.append(key, value));
  if (init?.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  const body = init?.body !== undefined ? init.body
    : method === "GET" || method === "HEAD" ? null : new Uint8Array(await foreign.arrayBuffer());
  return new Request(foreign.url, { method, headers, body: body as BodyInit | null });
}

/**
 * An in-memory Git smart HTTP server (receive-pack, protocol v1) for tests.
 * It checks every pack fully: trailer, object ids, connectivity from the new
 * head, and the expected old value of each ref, and it never accepts a
 * non-fast-forward update of the branch.
 */
export function createMemoryGitRemote(options: MemoryGitRemoteOptions = {}): MemoryGitRemote {
  const origin = (options.origin ?? "https://artifacts.memory.invalid").replace(/\/+$/, "");
  const now = options.now ?? Date.now;
  const repos = new Map<string, Repo>();
  const tokens = new Map<string, number>();
  const faults: MemoryRemoteFault[] = [];
  const requests: MemoryGitRemote["requests"] = [];
  let issued = 0;

  const repo = (name: string) => {
    const value = repos.get(name);
    if (!value) throw new Error(`unknown-repository:${name}`);
    return value;
  };
  const text = (status: number, body: string, headers: Record<string, string> = {}) =>
    new Response(body, { status, headers: { "content-type": "text/plain", ...headers } });

  function advertisement(target: Repo): Uint8Array {
    const capabilities = "report-status delete-refs side-band-64k quiet atomic object-format=sha1 agent=memory-remote";
    const lines: Uint8Array[] = [pktLine("# service=git-receive-pack\n"), FLUSH_PKT];
    const refs = [...target.refs.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
    if (refs.length === 0) lines.push(pktLine(`${ZERO} capabilities^{}\0${capabilities}\n`));
    refs.forEach(([name, id], index) => lines.push(pktLine(index === 0 ? `${id} ${name}\0${capabilities}\n` : `${id} ${name}\n`)));
    lines.push(FLUSH_PKT);
    return concatBytes(lines);
  }

  function parsePack(data: Uint8Array): EncodedGitObject[] {
    if (data.length < 32 || new TextDecoder().decode(data.subarray(0, 4)) !== "PACK") throw new Error("bad pack header");
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (view.getUint32(4) !== 2) throw new Error("unsupported pack version");
    const count = view.getUint32(8);
    const trailer = toHex(data.subarray(data.length - 20));
    if (createSha1().update(data.subarray(0, data.length - 20)).hex() !== trailer) throw new Error("pack checksum mismatch");
    const objects: EncodedGitObject[] = [];
    let offset = 12;
    for (let i = 0; i < count; i++) {
      let byte = data[offset++]!;
      const type = TYPES[(byte >> 4) & 7];
      if (!type) throw new Error("delta or unknown object type in pack");
      let size = byte & 0x0f;
      let shift = 4;
      while (byte & 0x80) { byte = data[offset++]!; size += (byte & 0x7f) * 2 ** shift; shift += 7; }
      const { output, next } = inflateZlib(data, offset);
      if (output.length !== size) throw new Error("object size mismatch");
      offset = next;
      objects.push({ id: hashObject(type, output), type, content: output });
    }
    if (offset !== data.length - 20) throw new Error("trailing bytes in pack");
    return objects;
  }

  function treeEntries(content: Uint8Array): Array<{ mode: string; name: string; id: GitObjectId }> {
    const entries: Array<{ mode: string; name: string; id: GitObjectId }> = [];
    let offset = 0;
    while (offset < content.length) {
      const space = content.indexOf(0x20, offset);
      const nul = content.indexOf(0, space);
      entries.push({
        mode: new TextDecoder().decode(content.subarray(offset, space)),
        name: new TextDecoder().decode(content.subarray(space + 1, nul)),
        id: toHex(content.subarray(nul + 1, nul + 21)),
      });
      offset = nul + 21;
    }
    return entries;
  }

  /** Every object reachable from `head` must exist, stopping at commits already reachable from `stop`. */
  function connected(lookup: (id: GitObjectId) => EncodedGitObject | undefined, head: GitObjectId, stop: GitObjectId | null): boolean {
    const seen = new Set<GitObjectId>();
    const pending = [head];
    while (pending.length > 0) {
      const id = pending.pop()!;
      if (seen.has(id) || id === stop) continue;
      seen.add(id);
      const object = lookup(id);
      if (!object) return false;
      if (object.type === "commit") {
        const { tree, parents } = parseCommitHeader(object.content);
        pending.push(tree, ...parents);
      } else if (object.type === "tree") {
        for (const entry of treeEntries(object.content)) pending.push(entry.id);
      }
    }
    return true;
  }

  function isAncestor(lookup: (id: GitObjectId) => EncodedGitObject | undefined, ancestor: GitObjectId, from: GitObjectId): boolean {
    let current: GitObjectId | undefined = from;
    while (current) {
      if (current === ancestor) return true;
      const object = lookup(current);
      if (!object || object.type !== "commit") return false;
      current = parseCommitHeader(object.content).parents[0];
    }
    return false;
  }

  function report(lines: string[], sideBand: boolean, messages: string): Uint8Array {
    const inner = concatBytes([...lines.map((line) => pktLine(`${line}\n`)), FLUSH_PKT]);
    if (!sideBand) return inner;
    const out: Uint8Array[] = [];
    if (messages) out.push(pktLine(concatBytes([Uint8Array.of(2), encoder.encode(messages)])));
    for (let offset = 0; offset < inner.length; offset += 65000) out.push(pktLine(concatBytes([Uint8Array.of(1), inner.subarray(offset, offset + 65000)])));
    out.push(FLUSH_PKT);
    return concatBytes(out);
  }

  async function receivePack(target: Repo, body: Uint8Array): Promise<Response> {
    const fault = faults.shift();
    if (fault?.kind === "server-error") return text(500, "internal error");
    target.pushes++;
    let offset = 0;
    const commands: Array<{ old: GitObjectId; next: GitObjectId; ref: string }> = [];
    let capabilities: string[] = [];
    for (;;) {
      const header = new TextDecoder().decode(body.subarray(offset, offset + 4));
      const length = Number.parseInt(header, 16);
      if (!/^[0-9a-f]{4}$/.test(header)) return text(400, "malformed request");
      if (length === 0) { offset += 4; break; }
      let line = pktText({ kind: "data", data: body.subarray(offset + 4, offset + length) })!;
      const nul = line.indexOf("\0");
      if (nul !== -1) { capabilities = line.slice(nul + 1).split(" "); line = line.slice(0, nul); }
      const [old, next, ref] = line.split(" ") as [string, string, string];
      commands.push({ old, next, ref });
      offset += length;
    }
    const sideBand = capabilities.includes("side-band-64k");
    if (fault?.kind === "move-head") target.refs.set(REPOSITORY_BRANCH, fault.head);
    if (fault?.kind === "capacity-repository" || fault?.kind === "capacity-account") {
      const scope = fault.kind === "capacity-repository" ? "repository" : "account";
      return new Response(report(["unpack ok", ...commands.map((c) => `ng ${c.ref} ${scope} storage limit exceeded`)], sideBand,
        `error: ${scope} storage limit exceeded\n`) as BodyInit);
    }
    if (fault?.kind === "refuse-text") {
      return new Response(report(["unpack ok", ...commands.map((c) => `ng ${c.ref} ${fault.text}`)], sideBand, "") as BodyInit);
    }
    let received: EncodedGitObject[] = [];
    const packBytes = body.subarray(offset);
    const deletesOnly = commands.every((c) => c.next === ZERO);
    if (!deletesOnly || packBytes.length > 0) {
      try {
        received = parsePack(packBytes);
      } catch (error) {
        return new Response(report([`unpack ${(error as Error).message}`, ...commands.map((c) => `ng ${c.ref} unpacker error`)], sideBand, "") as BodyInit);
      }
    }
    const incoming = new Map(received.map((object) => [object.id, object]));
    const lookup = (id: GitObjectId) => incoming.get(id) ?? target.objects.get(id);
    const results = commands.map((command) => {
      const current = target.refs.get(command.ref) ?? ZERO;
      if (current !== command.old) return `ng ${command.ref} stale info`;
      if (command.next === ZERO) return `ok ${command.ref}`;
      const object = lookup(command.next);
      if (!object) return `ng ${command.ref} missing necessary objects`;
      if (!connected(lookup, command.next, null)) return `ng ${command.ref} missing necessary objects`;
      if (command.ref.startsWith("refs/heads/") && current !== ZERO && !isAncestor(lookup, current, command.next)) return `ng ${command.ref} non-fast-forward`;
      return `ok ${command.ref}`;
    });
    const atomic = capabilities.includes("atomic");
    const allOk = results.every((line) => line.startsWith("ok "));
    if (allOk || !atomic) {
      for (const object of received) target.objects.set(object.id, object);
      commands.forEach((command, index) => {
        if (!results[index]!.startsWith("ok ")) return;
        if (command.next === ZERO) target.refs.delete(command.ref);
        else target.refs.set(command.ref, command.next);
      });
    }
    const lines = ["unpack ok", ...(atomic && !allOk ? results.map((line) => (line.startsWith("ok ") ? `ng ${line.slice(3)} atomic push failed` : line)) : results)];
    const bytes = report(lines, sideBand, "");
    if (fault?.kind === "drop-response") throw new TypeError("network connection lost");
    if (fault?.kind === "truncate-response") return new Response(bytes.subarray(0, Math.floor(bytes.length / 2)) as BodyInit);
    return new Response(bytes as BodyInit, { headers: { "content-type": "application/x-git-receive-pack-result" } });
  }

  const handler = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? (isRequestLike(input) ? input.signal : undefined) ?? null;
    // Like a real fetch, an aborted request fails before it reaches the server.
    // The signal is checked only here: an abort during handling is not observed.
    if (signal?.aborted) throw signal.reason ?? new DOMException("aborted", "AbortError");
    const request = await toRequest(input, init);
    const url = new URL(request.url);
    const match = /^\/git\/([^/]+)\/([^/]+)\.git\/(info\/refs|git-receive-pack|git-upload-pack)$/.exec(url.pathname);
    if (!url.href.startsWith(origin) || !match) return text(404, "not found");
    const [, , name, service] = match as unknown as [string, string, string, string];
    requests.push({ method: request.method, repository: name, service: service === "info/refs" ? `info/refs?${url.searchParams.get("service")}` : service });
    const auth = request.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const expires = tokens.get(token);
    if (expires === undefined || expires <= now()) return text(401, "authentication required: token expired or invalid", { "www-authenticate": "Basic realm=\"memory\"" });
    const target = repos.get(name);
    if (!target) return text(404, "repository not found");
    if (service === "info/refs") {
      if (url.searchParams.get("service") !== "git-receive-pack") return text(403, "only receive-pack is served");
      return new Response(advertisement(target) as BodyInit, { headers: { "content-type": "application/x-git-receive-pack-advertisement" } });
    }
    if (service !== "git-receive-pack" || request.method !== "POST") return text(405, "method not allowed");
    return receivePack(target, new Uint8Array(await request.arrayBuffer()));
  };

  const reader: RemoteObjectReader = {
    async readCommit(repository, id) {
      const object = repos.get(repository.name)?.objects.get(id);
      if (!object || object.type !== "commit") return null;
      return parseCommitHeader(object.content);
    },
    async readTree(repository, id) {
      const objects = repos.get(repository.name)?.objects;
      let object = objects?.get(id);
      if (object?.type === "commit") object = objects?.get(parseCommitHeader(object.content).tree);
      if (!object || object.type !== "tree") return null;
      return treeEntries(object.content).map((entry): RemoteTreeEntry => ({
        name: entry.name, mode: entry.mode, id: entry.id, type: entry.mode === "40000" ? "tree" : entry.mode === "160000" ? "commit" : "blob",
      }));
    },
  };

  return {
    fetch: handler as typeof fetch,
    reader,
    requests,
    createRepository(namespace, name) {
      if (!repos.has(name)) repos.set(name, { refs: new Map(), objects: new Map(), pushes: 0 });
      return { namespace, name, generation: 0, remote: `${origin}/git/${namespace}/${name}.git`, branch: "main" };
    },
    issueCredential(ttlMs = 15 * 60_000) {
      const token = `mem_${++issued}_${Math.random().toString(16).slice(2)}`;
      tokens.set(token, now() + ttlMs);
      return { token, expiresAt: new Date(now() + ttlMs).toISOString() };
    },
    revokeCredential(token) { tokens.delete(token); },
    head: (name) => repo(name).refs.get(REPOSITORY_BRANCH) ?? null,
    refs: (name) => repo(name).refs,
    object: (name, id) => repo(name).objects.get(id),
    pushCount: (name) => repo(name).pushes,
    setHead(name, head) {
      if (head === null) repo(name).refs.delete(REPOSITORY_BRANCH);
      else repo(name).refs.set(REPOSITORY_BRANCH, head);
    },
    putObject(name, object) { repo(name).objects.set(object.id, object); },
    inject(...items) { faults.push(...items); },
  };
}
