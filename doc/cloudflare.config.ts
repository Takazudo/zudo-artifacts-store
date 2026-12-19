import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "zudo-artifacts-store-docs",
    compatibilityDate: "2026-12-01",
    workersDev: false,
    previewUrls: false,
    assets: { notFoundHandling: "404-page" },
  },
});
