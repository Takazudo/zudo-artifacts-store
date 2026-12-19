import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { parse } from "parse5";

const origin = "https://zudo-artifacts-store.zudolab.dev";
const read = path => readFileSync(path, "utf8");
const files = dir => readdirSync(dir, { recursive: true }).sort();
const docs = files("src/content/docs").filter(f => f.endsWith(".mdx"));
assert.deepEqual(files("src/content/docs-ja").filter(f => f.endsWith(".mdx")), docs);
const japanese = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;
function checkLanguage(text, locale, label) {
  assert(text?.trim(), label + ": missing text");
  assert.equal(japanese.test(text), locale === "ja", label + ": wrong language");
}

const search = JSON.parse(read("dist/search-index.json"));
for (const file of docs) {
  const examples = [];
  for (const locale of ["", "ja"]) {
    const source = read("src/content/docs" + (locale ? "-ja" : "") + "/" + file);
    examples.push(source.match(/```[^]*?```/g) ?? []);
    const route = (locale ? "/ja" : "") + "/docs/" + file.replace(/(\/index)?\.mdx$/, "");
    const entry = search.find(entry => entry.url === route);
    assert(entry?.body.trim(), route);
    checkLanguage(entry.description, locale, route + " search description");
    assert(read("dist" + route + "/index.html").includes(origin + route), route);
  }
  assert.deepEqual(...examples, file);
}

const ids = new Map();
const links = [];
for (const file of files("dist").filter(f => f.endsWith(".html"))) {
  const path = "/" + file.replace(/index\.html$/, "");
  const html = read("dist/" + file);
  assert(!/Your Name|Ze Scaffold|zdtp\.zudolab|\/workspace\/|0\.0\.0-stage\.tgz/.test(html), file);
  const anchors = new Set();
  ids.set(path.replace(/\/$/, ""), anchors);
  const locale = path.startsWith("/ja/") ? "ja" : "";
  const home = path === "/" || path === "/ja/";
  const localizedPage = home || /^\/(?:ja\/)?docs\//.test(path);
  const paragraphs = [];
  let homeIntro;
  const nodeText = node => node?.nodeName === "#text"
    ? node.value : (node?.childNodes ?? []).map(nodeText).join("");
  function visit(node, inArticle = false) {
    const attrs = Object.fromEntries((node.attrs ?? []).map(a => [a.name, a.value]));
    if (localizedPage && node.nodeName === "html") assert.equal(attrs.lang, locale || "en", file);
    if (localizedPage && node.nodeName === "meta" &&
        (attrs.name === "description" || attrs.property === "og:description")) {
      checkLanguage(attrs.content, locale, file + " description");
    }
    inArticle ||= node.nodeName === "article";
    if (inArticle && node.nodeName === "p") paragraphs.push(nodeText(node));
    if (home && attrs.class?.split(/\s+/).includes("zd-compact-prose")) {
      homeIntro = nodeText(node.childNodes.find(child => child.nodeName === "p"));
    }
    if (attrs.id) anchors.add(attrs.id);
    if (attrs.rel === "canonical") assert.equal(attrs.href, origin + (path.replace(/\/$/, "") || "/"), file);
    for (const value of [attrs.src, attrs.href, attrs.property === "og:image" && attrs.content]) {
      if (!value) continue;
      const target = new URL(value, origin + path);
      if (target.origin === origin) links.push([file, target]);
    }
    node.childNodes?.forEach(child => visit(child, inArticle));
  }
  visit(parse(html));
  if (home) {
    checkLanguage(paragraphs[0], locale, file + " hero");
    checkLanguage(homeIntro, locale, file + " intro");
  }
  if (localizedPage) checkLanguage(paragraphs.join(" "), locale, file + " prose");
}
for (const [file, url] of links) {
  const path = decodeURIComponent(url.pathname).replace(/\/$/, "");
  const message = file + " → " + url.href;
  assert(ids.has(path) || statSync("dist" + path, { throwIfNoEntry: false })?.isFile(), message);
  if (url.hash) assert(ids.get(path)?.has(decodeURIComponent(url.hash.slice(1))), message);
}
for (const prefix of ["", "ja/"]) assert(read("dist/" + prefix + "llms.txt").includes("Artifacts Store"));
console.log(ids.size, "HTML pages,", links.length, "internal references,", docs.length, "locale pairs");
