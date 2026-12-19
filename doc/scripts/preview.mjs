import { Miniflare } from "miniflare";
import { readBuildOutput, getWorkerAssetsDir } from "@cloudflare/build-output-utils";

const root = process.cwd();
const { workers } = await readBuildOutput(root);
const { compatibilityDate, assets } = workers.default.config;
const server = new Miniflare({
  host: "127.0.0.1", port: 4321,
  workers: [{
    // Miniflare requires code even when its asset router has no user Worker.
    legacy: { serviceWorkerScript: "addEventListener('fetch', () => { throw Error('Unexpected worker invocation') })" },
    config: {
      name: "docs",
      compatibilityDate,
      assets: { ...assets, directory: getWorkerAssetsDir(root), hasUserWorker: false },
    },
  }],
});
console.log(String(await server.ready));
