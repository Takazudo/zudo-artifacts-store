import assert from "node:assert/strict";
import { loadAndParseConfig } from "@cloudflare/config";
import {
  cleanBuildOutputDir, writeAssets, writeWorkerConfig, writeRootConfig, readBuildOutput,
} from "@cloudflare/build-output-utils";

const root = process.cwd();
const buildContext = { mode: "production", isPreview: false };
const { config } = await loadAndParseConfig(root + "/cloudflare.config.ts", buildContext);
await cleanBuildOutputDir(root);
await writeRootConfig({ root, buildContext });
await writeWorkerConfig({ root, config: config.worker });
await writeAssets({ root, sourceDirectory: root + "/dist" });
const output = await readBuildOutput(root);
assert.equal(output.rootConfig.buildContext.mode, "production");
assert.deepEqual(output.workers.default.config, {
  name: "zudo-artifacts-store-docs",
  compatibilityDate: "2026-12-01",
  workersDev: false,
  previewUrls: false,
  assets: { notFoundHandling: "404-page" },
});
