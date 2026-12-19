/**
 * Node-only entry. It may use `node:` built-ins and spawn the `git` CLI;
 * the default entry must never import from here.
 */
import type { GitTransport } from "../transport.js";

export interface NativeGitTransportOptions {
  /** Absolute path of the git executable; defaults to `git` on a fixed PATH. */
  gitPath?: string;
  /** Per-operation deadline in milliseconds. */
  timeoutMs?: number;
  /** PEM bundle for HTTPS, e.g. a container CA. */
  caFile?: string;
}

export type NativeGitTransport = GitTransport & { readonly id: "native-git" };
