import { ArtifactsStoreError } from "./errors.js";
import { encodePack, type PackCompression } from "./git/pack.js";
import { demuxSideBand, FLUSH_PKT, parsePktLines, pktLine, pktText, type PktLine } from "./git/pkt-line.js";
import { classifyRefusal, DEFAULT_REFUSAL_PATTERNS, type RefusalPatterns } from "./refusal.js";
import { REPOSITORY_BRANCH, type RepositoryIdentity } from "./repository.js";
import type { GitObjectId } from "./snapshot.js";
import type {
  EncodedGitObject, GitTransport, PushOutcome, PushRequest, RefUpdate, RemoteHeadObservation, TransportCredential,
} from "./transport.js";

export const ZERO_OBJECT_ID: GitObjectId = "0000000000000000000000000000000000000000";
const OBJECT_ID = /^[0-9a-f]{40}$/;
const AGENT = "agent=zudo-artifacts-store/0.1";
/** Upper bound of an advertisement or report body; a larger answer is treated as malformed. */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/** Reads at most `limit` bytes of a body; returns null when it is longer. */
async function readCapped(response: Response, limit = MAX_RESPONSE_BYTES): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

/** After the pack was sent, these statuses do not prove the server will not still apply it. */
const AMBIGUOUS_STATUS = (status: number) => status === 408 || status >= 500;

export interface RefAdvertisement {
  refs: Map<string, GitObjectId>;
  capabilities: Set<string>;
}

/**
 * Parses a protocol v1 smart HTTP ref advertisement (`info/refs?service=…`).
 * An empty repository advertises only `capabilities^{}` with the zero id.
 */
export function parseRefAdvertisement(body: Uint8Array, service: "git-receive-pack" | "git-upload-pack"): RefAdvertisement {
  const lines = parsePktLines(body);
  const first = lines[0] ? pktText(lines[0]) : null;
  if (first !== `# service=${service}` || lines[1]?.kind !== "flush") throw new TypeError("malformed-ref-advertisement");
  const refs = new Map<string, GitObjectId>();
  const capabilities = new Set<string>();
  let index = 2;
  let ended = false;
  for (; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.kind === "flush") { ended = true; index++; break; }
    let text = pktText(line);
    if (text === null) throw new TypeError("malformed-ref-advertisement");
    const nul = text.indexOf("\0");
    if (nul !== -1) {
      if (index !== 2) throw new TypeError("malformed-ref-advertisement");
      for (const capability of text.slice(nul + 1).split(" ")) if (capability) capabilities.add(capability);
      text = text.slice(0, nul);
    }
    const match = /^([0-9a-f]{40}) (\S+)$/.exec(text);
    if (!match) throw new TypeError("malformed-ref-advertisement");
    const [, id, name] = match as unknown as [string, string, string];
    if (name === "capabilities^{}") {
      if (id !== ZERO_OBJECT_ID) throw new TypeError("malformed-ref-advertisement");
      continue;
    }
    refs.set(name, id);
  }
  if (!ended || index !== lines.length) throw new TypeError("malformed-ref-advertisement");
  return { refs, capabilities };
}

/** Reads the branch head and shape out of an advertisement. */
export function observeAdvertisement(advertisement: RefAdvertisement): RemoteHeadObservation {
  const head = advertisement.refs.get(REPOSITORY_BRANCH) ?? null;
  const otherBranches = [...advertisement.refs.keys()].some((name) => name.startsWith("refs/heads/") && name !== REPOSITORY_BRANCH);
  return { head, expectedShape: !otherBranches };
}

export interface ReceivePackReport {
  unpack: string;
  refs: Map<string, { ok: true } | { ok: false; reason: string }>;
  /** Side-band progress and error text, for refusal classification. */
  messages: string;
}

/**
 * Parses a `report-status` response, with or without side-band-64k. Throws
 * `malformed-report-status` when the report is truncated or incomplete.
 */
export function parseReceivePackResult(body: Uint8Array, sideBand: boolean): ReceivePackReport {
  let lines: PktLine[];
  let messages = "";
  try {
    lines = parsePktLines(body);
    if (sideBand) {
      const demuxed = demuxSideBand(lines);
      messages = `${demuxed.progress}${demuxed.error}`;
      if (!demuxed.flushed) throw new TypeError("missing-flush");
      lines = parsePktLines(demuxed.payload);
    }
  } catch {
    throw new TypeError("malformed-report-status");
  }
  const texts: string[] = [];
  let flushed = false;
  for (const line of lines) {
    if (line.kind === "flush") { flushed = true; break; }
    const text = pktText(line);
    if (text === null) throw new TypeError("malformed-report-status");
    texts.push(text);
  }
  if (!flushed || !texts[0]?.startsWith("unpack ")) throw new TypeError("malformed-report-status");
  const refs: ReceivePackReport["refs"] = new Map();
  for (const text of texts.slice(1)) {
    if (text.startsWith("ok ")) refs.set(text.slice(3), { ok: true });
    else if (text.startsWith("ng ")) {
      const rest = text.slice(3);
      const space = rest.indexOf(" ");
      refs.set(space === -1 ? rest : rest.slice(0, space), { ok: false, reason: space === -1 ? "" : rest.slice(space + 1) });
    } else if (!text.startsWith("option ")) throw new TypeError("malformed-report-status");
  }
  return { unpack: texts[0].slice(7), refs, messages };
}

export interface SmartHttpTransportOptions {
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Per-request deadline in milliseconds. Default 60 s. */
  timeoutMs?: number;
  /** Credentials closer than this to expiry are refused before sending. Default 10 s. */
  credentialSkewMs?: number;
  /** Clock for credential expiry checks. Default `Date.now`. */
  now?: () => number;
  compression?: PackCompression;
  refusalPatterns?: RefusalPatterns;
}

class HttpFailure extends Error {
  constructor(readonly status: number, readonly text: string) {
    super(`http-${status}`);
  }
}

/**
 * The dependency-free Worker transport: Git smart HTTP receive-pack,
 * protocol v1, `report-status`, a version 2 pack without deltas, and one ref
 * update with the expected old value. It never forces and never sends a
 * deletion of the checkpoint branch.
 */
export function createSmartHttpTransport(options: SmartHttpTransportOptions = {}): GitTransport {
  const fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 60_000;
  const skew = options.credentialSkewMs ?? 10_000;
  const now = options.now ?? Date.now;
  const patterns = options.refusalPatterns ?? DEFAULT_REFUSAL_PATTERNS;

  const endpoint = (repository: RepositoryIdentity, path: string) => `${repository.remote.replace(/\/+$/, "")}/${path}`;
  const headers = (credential: TransportCredential, extra: Record<string, string> = {}) => ({
    authorization: `Bearer ${credential.token}`,
    "user-agent": "zudo-artifacts-store/0.1",
    ...extra,
  });
  const deadline = (signal: AbortSignal | undefined) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  };
  const expired = (credential: TransportCredential) => {
    const at = Date.parse(credential.expiresAt);
    return !Number.isFinite(at) || at - skew <= now();
  };

  async function advertise(repository: RepositoryIdentity, credential: TransportCredential, signal?: AbortSignal): Promise<RefAdvertisement> {
    const response = await fetchImpl(endpoint(repository, "info/refs?service=git-receive-pack"), {
      method: "GET",
      headers: headers(credential),
      // A redirect would carry the bearer token elsewhere; it is refused, never followed.
      redirect: "manual",
      signal: deadline(signal),
    });
    const body = await readCapped(response);
    if (body === null) throw new HttpFailure(response.status, "response-too-large");
    if (response.status !== 200) throw new HttpFailure(response.status, new TextDecoder().decode(body.subarray(0, 4096)));
    return parseRefAdvertisement(body, "git-receive-pack");
  }

  async function readRemoteHead(repository: RepositoryIdentity, credential: TransportCredential, signal?: AbortSignal): Promise<RemoteHeadObservation> {
    if (expired(credential)) throw new ArtifactsStoreError("credential-expired");
    try {
      return observeAdvertisement(await advertise(repository, credential, signal));
    } catch (error) {
      if (error instanceof HttpFailure && classifyRefusal(error, patterns) === "credential") throw new ArtifactsStoreError("credential-expired");
      throw new ArtifactsStoreError("transient", error instanceof Error ? error.message : "transient");
    }
  }

  /** Nothing was sent: classify a failure to read the advertisement as a refusal with no Git effect. */
  function refusedBeforeSend(error: unknown): PushOutcome {
    if (error instanceof HttpFailure) return { kind: "refused", refusal: classifyRefusal(error, patterns), gitEffect: "none" };
    return { kind: "refused", refusal: "other", gitEffect: "none" };
  }

  /**
   * After the remote said no (or said something ambiguous), read the head
   * again. Only an unchanged head proves the push had no effect.
   */
  async function settle(request: PushRequest, evidence: { status?: number; text: string }, ambiguous = false): Promise<PushOutcome> {
    let observed: RemoteHeadObservation;
    try {
      observed = observeAdvertisement(await advertise(request.repository, request.credential, request.signal));
    } catch {
      return { kind: "uncertain", reason: "network" };
    }
    if (observed.head === request.intendedHead) return { kind: "accepted", head: request.intendedHead };
    if (observed.head !== request.expectedHead) return { kind: "rejected-stale", remoteHead: observed.head };
    // An unchanged head right after a gateway error does not prove the update will not still land.
    if (ambiguous) return { kind: "uncertain", reason: "malformed-response" };
    return { kind: "refused", refusal: classifyRefusal(evidence, patterns), gitEffect: "none" };
  }

  async function send(
    repository: RepositoryIdentity, credential: TransportCredential, commands: string[], capabilities: Set<string>,
    pack: Uint8Array[] | null, signal: AbortSignal | undefined,
  ): Promise<{ kind: "response"; status: number; body: Uint8Array; sideBand: boolean } | { kind: "lost"; reason: "network" | "timeout" }> {
    const sideBand = capabilities.has("side-band-64k");
    const wanted = ["report-status", ...(sideBand ? ["side-band-64k"] : []), ...(capabilities.has("quiet") ? ["quiet"] : []),
      ...(commands.length > 1 && capabilities.has("atomic") ? ["atomic"] : []), AGENT];
    const parts: Uint8Array[] = commands.map((command, index) => pktLine(index === 0 ? `${command}\0${wanted.join(" ")}` : command));
    parts.push(FLUSH_PKT);
    if (pack) parts.push(...pack);
    const body = new Blob(parts as Uint8Array<ArrayBuffer>[]);
    const timeout = deadline(signal);
    try {
      const response = await fetchImpl(endpoint(repository, "git-receive-pack"), {
        method: "POST",
        headers: headers(credential, {
          "content-type": "application/x-git-receive-pack-request",
          accept: "application/x-git-receive-pack-result",
        }),
        body,
        redirect: "manual",
        signal: timeout,
      });
      const bytes = await readCapped(response);
      if (bytes === null) return { kind: "lost", reason: "network" };
      return { kind: "response", status: response.status, body: bytes, sideBand };
    } catch {
      return { kind: "lost", reason: timeout.aborted ? "timeout" : "network" };
    }
  }

  async function push(request: PushRequest): Promise<PushOutcome> {
    if (request.expectedHead !== null && !OBJECT_ID.test(request.expectedHead)) throw new ArtifactsStoreError("invalid-input", "invalid-expected-head");
    if (!OBJECT_ID.test(request.intendedHead) || request.intendedHead === request.expectedHead) throw new ArtifactsStoreError("invalid-input", "invalid-intended-head");
    if (expired(request.credential)) return { kind: "refused", refusal: "credential", gitEffect: "none" };
    const objects: EncodedGitObject[] = [];
    for await (const object of request.objects) objects.push(object);

    let advertisement: RefAdvertisement;
    try {
      advertisement = await advertise(request.repository, request.credential, request.signal);
    } catch (error) {
      return refusedBeforeSend(error);
    }
    const current = observeAdvertisement(advertisement).head;
    if (current !== request.expectedHead) return { kind: "rejected-stale", remoteHead: current };
    if (!advertisement.capabilities.has("report-status")) return { kind: "refused", refusal: "other", gitEffect: "none" };

    const pack = await encodePack(objects, options.compression);
    const command = `${request.expectedHead ?? ZERO_OBJECT_ID} ${request.intendedHead} ${REPOSITORY_BRANCH}`;
    const result = await send(request.repository, request.credential, [command], advertisement.capabilities, pack.chunks, request.signal);
    if (result.kind === "lost") return { kind: "uncertain", reason: result.reason };
    const text = new TextDecoder().decode(result.body.subarray(0, 8192));
    if (result.status !== 200) return settle(request, { status: result.status, text }, AMBIGUOUS_STATUS(result.status));
    let report: ReceivePackReport;
    try {
      report = parseReceivePackResult(result.body, result.sideBand);
    } catch {
      return { kind: "uncertain", reason: "malformed-response" };
    }
    const status = report.refs.get(REPOSITORY_BRANCH);
    if (report.unpack === "ok" && status?.ok === true) return { kind: "accepted", head: request.intendedHead };
    if (status === undefined && report.unpack === "ok") return { kind: "uncertain", reason: "malformed-response" };
    const reason = status && !status.ok ? status.reason : "";
    return settle(request, { text: [report.messages, `unpack ${report.unpack}`, reason].join("\n") });
  }

  async function updateRefs(repository: RepositoryIdentity, credential: TransportCredential, updates: RefUpdate[], signal?: AbortSignal): Promise<PushOutcome> {
    if (updates.length === 0) throw new ArtifactsStoreError("invalid-input", "empty-ref-update");
    for (const update of updates) {
      if (update.ref === REPOSITORY_BRANCH || !/^refs\/[A-Za-z0-9._\/-]+$/.test(update.ref) || update.ref.includes("..")) {
        throw new ArtifactsStoreError("invalid-input", "invalid-ref-update");
      }
      if ((update.expectedOld !== null && !OBJECT_ID.test(update.expectedOld)) || (update.next !== null && !OBJECT_ID.test(update.next))) {
        throw new ArtifactsStoreError("invalid-input", "invalid-ref-update");
      }
    }
    if (expired(credential)) return { kind: "refused", refusal: "credential", gitEffect: "none" };
    let advertisement: RefAdvertisement;
    try {
      advertisement = await advertise(repository, credential, signal);
    } catch (error) {
      return refusedBeforeSend(error);
    }
    const head = observeAdvertisement(advertisement).head;
    if (updates.some((update) => (advertisement.refs.get(update.ref) ?? null) !== update.expectedOld)) return { kind: "rejected-stale", remoteHead: head };
    const deletes = updates.every((update) => update.next === null);
    if ((updates.some((update) => update.next === null) && !advertisement.capabilities.has("delete-refs"))
      || (updates.length > 1 && !advertisement.capabilities.has("atomic"))) {
      return { kind: "refused", refusal: "other", gitEffect: "none" };
    }
    const commands = updates.map((update) => `${update.expectedOld ?? ZERO_OBJECT_ID} ${update.next ?? ZERO_OBJECT_ID} ${update.ref}`);
    const pack = deletes ? null : (await encodePack([], "store")).chunks;
    const result = await send(repository, credential, commands, advertisement.capabilities, pack, signal);
    if (result.kind === "lost") return { kind: "uncertain", reason: result.reason };
    let report: ReceivePackReport | null = null;
    if (result.status === 200) {
      try { report = parseReceivePackResult(result.body, result.sideBand); } catch { return { kind: "uncertain", reason: "malformed-response" }; }
      if (report.unpack === "ok" && updates.every((update) => report!.refs.get(update.ref)?.ok === true)) return { kind: "accepted", head: head ?? ZERO_OBJECT_ID };
    }
    let after: RefAdvertisement;
    try { after = await advertise(repository, credential, signal); } catch { return { kind: "uncertain", reason: "network" }; }
    const unchanged = updates.every((update) => (after.refs.get(update.ref) ?? null) === update.expectedOld);
    const applied = updates.every((update) => (after.refs.get(update.ref) ?? null) === update.next);
    if (applied) return { kind: "accepted", head: head ?? ZERO_OBJECT_ID };
    if (!unchanged) return { kind: "rejected-stale", remoteHead: observeAdvertisement(after).head };
    const text = report ? [report.messages, `unpack ${report.unpack}`, ...[...report.refs.values()].map((r) => (r.ok ? "" : r.reason))].join("\n")
      : new TextDecoder().decode(result.body.subarray(0, 8192));
    return { kind: "refused", refusal: classifyRefusal({ status: result.status, text }, patterns), gitEffect: "none" };
  }

  return { id: "smart-http", readRemoteHead, push, updateRefs };
}

