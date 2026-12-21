import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const live = process.argv.includes("--live");
const origin = live ? "https://zudo-artifacts-store.zudolab.dev" : "http://127.0.0.1:4321";
const root = ".cloudflare/output/v1/workers/default/assets";
const home = readFileSync(root + "/index.html", "utf8");
const paths = ["/", "/ja/", "/docs/guides/delivery/", "/ja/docs/reference/runtime/",
  "/docs/getting-started/quick-start/", "/ja/docs/changelog/", "/search-index.json",
  "/favicon.svg", "/img/social-card.png", "/img/brand/zudo-artifacts-store-08.svg",
  "/img/brand/zudo-artifacts-store-08-lockup.svg",
  "/img/brand/zudo-artifacts-store-08-lockup-white.svg",
  ...home.match(/\/assets\/[\w.-]+\.(?:js|css)/g)];
assert(paths.some(path => path.endsWith(".js")) && paths.some(path => path.endsWith(".css")));

async function check(path) {
  const missing = path === "/missing-doc/";
  const response = await fetch(origin + path, { redirect: "error", signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, missing ? 404 : 200, path);
  const bytes = Buffer.from(await response.arrayBuffer());
  const file = missing ? "/404.html" : path.endsWith("/") ? path + "index.html" : path;
  assert(bytes.equals(readFileSync(root + file)), "Different content for " + path);
}

for (let attempt = 1; ; attempt++) {
  try {
    await Promise.all([...paths, "/missing-doc/"].map(check));
    console.log("Verified", origin, paths, "and 404");
    break;
  } catch (error) {
    // Live checks start immediately after deploy. Give the published assets
    // time to replace the previous revision before failing the byte compare.
    if (attempt >= (live ? 18 : 15)) throw error;
    await delay(live ? 5000 : 1000);
  }
}
