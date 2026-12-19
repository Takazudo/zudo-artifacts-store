import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { deploymentMode, diagnostic } from "./deploy.mjs";

test("only an unambiguous initial deployment matches the bootstrap", () => {
  const version = { version_id: "fixture", percentage: 100 };
  const initial = { versions: [version] };
  const expected = createHash("sha256").update(version.version_id).digest("hex");
  assert.equal(deploymentMode([initial], expected), "bootstrap");
  assert.equal(deploymentMode([initial]), "strict");
  for (const history of [[], [initial, initial], [{ versions: [version, version] }],
    [{ versions: [{ ...version, percentage: 50 }] }], null]) {
    assert.throws(() => deploymentMode(history, expected));
  }
});

test("only predetermined categories and numeric diagnostics survive", () => {
  assert.equal(diagnostic("untrusted text\n::error::untrusted"), "CLI startup");
  assert.equal(diagnostic("Deploy\n│ [code: 10000] private\n│ 403 Forbidden"),
    "Worker preflight, HTTP 403, Cloudflare code 10000");
  assert.equal(diagnostic("Aborting the upload operation [code: not-numeric]"), "remote conflict");
});

// Exercise the pinned CLI against a local API with no real credentials.
// The ordinary strict run must refuse the API-created placeholder before writing.
test("bootstrap takeover uses the prebuilt assets only and leaves routing alone", async t => {
  const calls = [];
  const worker = "zudo-artifacts-store-docs";
  const script = "/scripts/" + worker;
  const api = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, "Bearer fixture");
    const path = request.url.split("?")[0].replace(/^\/accounts\/fixture\/workers/, "");
    const action = request.method + " " + path;
    calls.push(action);
    let data = "";
    for await (const chunk of request) data += chunk;
    let result;
    switch (action) {
      case "GET " + script + "/deployments":
        result = { deployments: [{ versions: [{ version_id: "fixture", percentage: 100 }] }] };
        break;
      case "GET /services/" + worker:
        result = { default_environment: { environment: "production", script: { last_deployed_from: "api" } } };
        break;
      case "POST " + script + "/assets-upload-session": {
        const { manifest } = JSON.parse(data);
        for (const file of ["/index.html", "/ja/index.html", "/404.html", "/search-index.json"]) {
          assert.ok(manifest[file]);
        }
        result = { jwt: "fixture", buckets: [] };
        break;
      }
      case "POST " + script + "/versions":
        result = { id: "fixture", metadata: {}, resources: { script: {}, bindings: [] } };
        break;
      case "POST " + script + "/deployments":
      case "PATCH " + script + "/script-settings":
        result = {};
        break;
      case "GET /workers/" + worker:
        result = { subdomain: { enabled: false, previews_enabled: false }, routes: [], domains: [] };
        break;
      case "POST " + script + "/subdomain":
        result = JSON.parse(data);
        assert.deepEqual(result, { enabled: false, previews_enabled: false });
        break;
      default:
        assert.fail("Unexpected API request");
    }
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ success: true, result, errors: [] }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => api.close());
  async function run(mode) {
    const child = spawn(process.execPath, ["--input-type=module", "-e",
      'import { runClient } from "./scripts/deploy.mjs"; try { runClient(process.argv[1]); } catch { process.exitCode = 1; }', mode], {
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, CI: "true",
        CLOUDFLARE_API_BASE_URL: "http://127.0.0.1:" + api.address().port,
        CLOUDFLARE_ACCOUNT_ID: "fixture", CLOUDFLARE_API_TOKEN: "fixture",
        WRANGLER_SEND_METRICS: "false",
      },
    });
    let output = "";
    child.stderr.on("data", data => output += data);
    child.stdout.on("data", data => output += data);
    const [code] = await once(child, "close");
    return { code, output };
  }
  assert.deepEqual(await run("strict"), { code: 1, output: "Deployment failed during remote conflict\n" });
  assert(calls.every(action => action.startsWith("GET ")));
  assert.deepEqual(await run("bootstrap"), { code: 0, output: "" });
  assert(calls.includes("POST " + script + "/deployments"));
});
