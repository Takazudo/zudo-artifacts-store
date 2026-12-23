import assert from "node:assert/strict";
import { chromium } from "playwright";

const baseURL = process.env.PREVIEW_URL ?? "http://127.0.0.1:4321";
const browser = await chromium.launch({ executablePath: process.env.CHROME });
try {
  const page = await browser.newPage({ baseURL, reducedMotion: "reduce", permissions: ["clipboard-read", "clipboard-write"] });
  page.setDefaultTimeout(6000);
  const failures = [];
  page.on("response", response => {
    if (response.status() >= 400) failures.push(response.url());
  });
  page.on("console", msg => { if (msg.type() === "error") failures.push(msg.text()); });
  page.on("pageerror", error => failures.push(error.message));
  for (const locale of ["", "/ja"]) {
    const sections = ["getting-started", "guides", "reference", "changelog"];
    const labels = locale
      ? ["はじめに", "使い方", "API リファレンス", "Changelog"]
      : ["Getting Started", "Guides", "Reference", "Changelog"];
    const docs = locale + "/docs/";
    const header = page.locator("[data-nav-item]");
    const menu = page.getByRole("button", { name: locale ? "サイドバーを開く" : "Open sidebar" });
    async function checkLinks(links) {
      assert.deepEqual(await links.allInnerTexts(), labels);
      assert.deepEqual(await links.evaluateAll(nodes => nodes.map(a => a.pathname)),
        sections.map(section => docs + section));
    }
    async function checkScope(section) {
      const active = page.locator('[data-nav-item][aria-current="page"]');
      await page.locator(`[data-nav-category="${section}"][aria-current="page"]`).first()
        .waitFor({ state: "attached" });
      assert.equal(await active.count(), 1);
      const mobile = page.viewportSize().width < 1024;
      if (!mobile) {
        assert(await active.isVisible());
        const color = link => link.evaluate(node => getComputedStyle(node).color);
        assert.notEqual(await color(active), await color(page.locator('[data-nav-item]:not([aria-current="page"])').first()));
      }
      const scope = page.locator(mobile
        ? "header [data-sidebar-scope]" : "[data-sidebar-scope]:not(header *)").first();
      await scope.locator(`a[href="${docs + section}"]`).first().waitFor();
      assert.equal(await page.locator("[data-sidebar-scope-toolbar]").count(), 0);
      const paths = await scope.locator("a:visible").evaluateAll(nodes => nodes.map(a => a.pathname));
      assert(paths.every(path => path === docs + section || path.startsWith(docs + section + "/")));
    }

    await page.goto(locale + "/");
    await checkLinks(header);
    const grid = page.locator("[data-site-nav]");
    assert.deepEqual(await grid.locator("[data-site-tree-root]").evaluateAll(
      nodes => nodes.map(node => node.dataset.siteTreeRoot)), sections.slice(0, 3));
    const utility = page.locator("[data-home-secondary-nav]");
    assert.equal(await utility.locator("a").count(), 1);
    assert.equal((await utility.innerText()).trim(), "Changelog");
    assert.equal(await utility.locator("a").getAttribute("href"), docs + "changelog");
    for (const width of [1023, 1024]) {
      await page.setViewportSize({ width, height: 820 });
      assert.equal(await menu.isVisible(), width < 1024);
      assert.equal(await header.first().isVisible(), width >= 1024);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      const box = await grid.boundingBox();
      assert((await utility.boundingBox()).y >= box.y + box.height - 1);
    }

    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto(docs + "guides/delivery/");
    await checkScope("guides");
    await header.nth(2).focus();
    await page.keyboard.press("Enter");
    await page.waitForURL(/docs\/reference\/?$/);
    await checkScope("reference");
    await page.goBack();
    await checkScope("guides");
    await page.goForward();
    await checkScope("reference");
    for (const section of sections) {
      await header.nth(sections.indexOf(section)).click();
      await page.waitForURL(url => url.pathname.replace(/\/$/, "") === docs + section);
      await checkScope(section);
      assert.equal(await page.title(), labels[sections.indexOf(section)] + " | Artifacts Store");
    }

    await page.setViewportSize({ width: 390, height: 820 });
    await page.goto(docs + "guides/delivery/");
    await menu.click();
    await checkScope("guides");
    await page.getByRole("button", { name: locale ? "メインメニューに戻る" : "Back to main menu" }).click();
    const links = page.locator(`header a[href^="${docs}"]:visible`);
    await links.nth(3).waitFor();
    await checkLinks(links);
    await page.screenshot({ animations: "disabled", path: `screenshots/${locale ? "ja" : "en"}-menu.png` });
    await links.last().click();
    await page.waitForURL(/docs\/changelog\/?$/);
    await menu.click();
    await checkScope("changelog");
    await page.screenshot({ animations: "disabled", path: `screenshots/${locale ? "ja" : "en"}-drawer.png` });
    await page.keyboard.press("Escape");
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.keyboard.press("Tab");
  assert(await page.locator(":focus-visible").count());
  await page.locator('a[href="/docs/getting-started"]:visible').first().click();
  await page.waitForURL(/getting-started/);
  await page.locator('a[href*="quick-start"]:visible').first().click();
  await page.waitForURL(/quick-start/);
  await page.locator("pre").first().hover();
  await page.getByLabel("Copy code", { exact: true }).first().click();
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /npm install/);
  await page.goto("/docs/reference/runtime/");
  await page.locator('a[href="#worker-safe-root"]:visible').last().click();
  await page.waitForURL(/#worker-safe-root$/);
  await page.locator('[aria-label^="Appearance"]:visible').first().click();
  await page.locator("dialog[open]").getByText("Dark", { exact: true }).first().click();
  await page.keyboard.press("Escape");
  await page.locator('[aria-label="Appearance: Dark"]:visible').first().waitFor();
  await page.reload();
  await page.locator('[aria-label="Appearance: Dark"]:visible').first().waitFor();
  await page.locator("[data-language-toggle]:visible").first().click();
  await page.locator('a[href^="/ja/docs/reference/runtime"]:visible').first().click();
  await page.waitForURL(/\/ja\/docs\/reference\/runtime/);
  await page.goto("/");
  await page.locator("[data-open-search]:visible").first().click();
  const input = page.locator("[data-search-input]:visible").first();
  await input.fill("checkpoint");
  await page.locator("[data-search-results]:visible a").first().waitFor();
  await input.fill("zxq987654321notfound");
  await page.locator("[data-search-results]:visible a").first().waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  assert.deepEqual(failures, []);
  assert.equal((await page.goto("/missing-doc/")).status(), 404);
  await page.screenshot({ path: "screenshots/404.png" });
} finally {
  await browser.close();
}
