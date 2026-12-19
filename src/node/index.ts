/**
 * Node-only entry. It may use `node:` built-ins and spawn the `git` CLI;
 * the default entry must never import from here.
 */
export { createNativeGitTransport, type NativeGitTransport, type NativeGitTransportOptions } from "./native-git.js";
