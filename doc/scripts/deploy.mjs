import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";

// Only the operator-confirmed, empty 404 bootstrap may be replaced in API
// conflict mode. Compare its fingerprint without publishing the version ID.
const bootstrap = "abc30253c0114a07218ab9fd72142637e952e33270754179660c2ffc10b740ed";
const worker = "zudo-artifacts-store-docs";
const fingerprint = id => createHash("sha256").update(id).digest("hex");

export function deploymentMode(history, expected = bootstrap) {
  const versions = history?.[0]?.versions;
  if (!Array.isArray(history) || !Array.isArray(versions) || versions.length !== 1 ||
      versions[0]?.percentage !== 100 || !versions[0].version_id) {
    throw new Error("Unknown or split deployment");
  }
  if (fingerprint(versions[0].version_id) !== expected) return "strict";
  if (history.length !== 1) throw new Error("Bootstrap rollback");
  return "bootstrap";
}

// Never relay child output, API messages, URLs or identifiers into public logs.
export function diagnostic(raw) {
  const text = stripVTControlCharacters(raw);
  const code = text.match(/\[code: (\d{1,6})\]/)?.[1];
  const status = text.match(/(?:^|\n)[│ ]*([45]\d\d) [A-Z]/)?.[1];
  const stage = [
    [/Aborting the upload operation|traffic split/, "remote conflict"],
    [/Uploaded zudo-artifacts-store-docs/, "post-upload configuration"],
    [/Total Upload:/, "version or deployment"],
    [/Starting asset upload/, "asset upload"],
    [/Building list of assets/, "asset manifest"],
    [/Deploy/, "Worker preflight"],
  ].find(([pattern]) => pattern.test(text))?.[1] ?? "CLI startup";
  return [stage, status && "HTTP " + status, code && "Cloudflare code " + code].filter(Boolean).join(", ");
}

async function readWorker(path, category) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  if (!account || !token) throw new Error("Missing credentials");
  const url = "https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(account) + "/workers/" + path;
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + token },
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.success !== true) {
    const code = body?.errors?.[0]?.code;
    console.error(category, "HTTP", response.status);
    if (Number.isInteger(code) && code > 0 && code < 1000000) console.error("Cloudflare code", code);
    throw new Error("Worker read failed");
  }
  return body.result;
}

export function runClient(mode) {
  const args = ["deploy", "--prebuilt", "--mode", "production", "--no-provision"];
  if (mode === "bootstrap") args.push("--force");
  const child = spawnSync("./node_modules/.bin/cf", args, {
    encoding: "utf8", timeout: 180000, stdio: ["ignore", "pipe", "pipe"],
  });
  if (child.status !== 0) {
    console.error("Deployment failed during " + diagnostic(child.stdout + "\n" + child.stderr));
    throw new Error("CLI failure");
  }
}

if (import.meta.main) {
  let phase = "credentials";
  try {
    const env = process.env;
    if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_API_TOKEN) throw new Error();
    phase = "deployment history";
    const { deployments } = await readWorker("scripts/" + worker + "/deployments", phase);
    phase = "traffic check";
    const mode = deploymentMode(deployments);
    phase = "service metadata";
    const service = await readWorker("services/" + worker, phase);
    const source = service.default_environment.script.last_deployed_from;
    const takeover = mode === "bootstrap" && source === "api";
    if (takeover) {
      phase = "bootstrap version inventory";
      const items = await readWorker("workers/" + worker + "/versions", phase);
      if (items.length !== 1 || items[0].id !== deployments[0].versions[0].version_id) throw new Error();
    }
    phase = "latest main";
    const head = spawnSync("git", ["ls-remote", "--exit-code", "origin", "refs/heads/main"],
      { encoding: "utf8", timeout: 15000 });
    if (head.status !== 0 || head.stdout.split("\t")[0] !== env.GITHUB_SHA) throw new Error();
    console.log("Current main confirmed");
    phase = "cf deploy";
    console.log(takeover ? "Replacing verified API bootstrap" : "Strict deployment");
    runClient(takeover ? "bootstrap" : "strict");
  } catch {
    console.error("Stopped at " + phase);
    process.exitCode = 1;
  }
}
