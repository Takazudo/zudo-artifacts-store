import assert from "node:assert/strict";
import { chromium } from "playwright";

const reference = process.argv.includes("--editor");
const baseURL = reference ? "https://zudo-editor.zudolab.dev" : process.env.SITE || "http://127.0.0.1:4321";
const browser = await chromium.launch({ executablePath: process.env.CHROME });
try {
  const page = await browser.newPage({ baseURL, reducedMotion: "reduce" });
  const failures = [];
  page.on("pageerror", e => failures.push(e.message));
  page.on("console", m => { if (m.type() === "error") failures.push(m.text()); });
  page.on("response", r => { if (r.status() >= 400) failures.push(r.url()); });
  for (const lang of ["en", "ja"]) {
    const prefix = lang === "en" ? "/" : "/ja/";
    const pages = ["", reference ? "docs/guides/modes/" : "docs/guides/delivery/",
      reference ? "docs/reference/editor/" : "docs/reference/runtime/", "docs/changelog/"];
    for (const [index, route] of pages.entries()) {
      await page.goto(prefix + route, { waitUntil: "domcontentloaded" });
      await page.locator("h1").first().waitFor();
      for (const [width, height] of [[1440, 900], [390, 844]]) {
        await page.setViewportSize({ width, height });
        for (const colorScheme of ["light", "dark"]) {
          await page.emulateMedia({ colorScheme });
          await page.evaluate(() => document.fonts.ready);
          await page.waitForTimeout(300);
          const path = 'screenshots/' + (reference ? "editor" : "store") + '-' + [lang,index,width,colorScheme].join('-') + '.png';
          await page.screenshot({ path, animations: "disabled" });
          console.log(path);
          if (!reference) {
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
            const home = page.getByRole("link", { name: "Artifacts Store", exact: true });
            assert.equal(await home.getAttribute("href"), prefix);
            const icon = home.locator("[data-header-brand-icon]");
            assert.equal(await icon.getAttribute("aria-hidden"), "true");
            const box = await icon.boundingBox();
            assert(box && box.width >= 20 && box.width === box.height);
            assert(await home.evaluate(link => link.scrollWidth <= link.clientWidth));
            assert.equal(await page.locator('link[rel="icon"]').getAttribute("href"), "/favicon.svg");
            const masks = page.locator('[style*="zudo-artifacts-store-08.svg"]');
            assert.equal(await masks.count(), index === 0 ? 2 : 1);
            for (const mask of await masks.all()) {
              assert(await mask.isVisible());
              assert.match(await mask.evaluate(el => getComputedStyle(el).maskImage), /zudo-artifacts-store-08\.svg/);
            }
          }
        }
      }
    }
  }
  if (!reference) assert.deepEqual(failures, []);
} finally {
  await browser.close();
}
