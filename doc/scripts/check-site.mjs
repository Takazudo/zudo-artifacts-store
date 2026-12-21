import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { parse } from "parse5";

const origin = "https://zudo-artifacts-store.zudolab.dev";
const socialImage = origin + "/img/social-card.png";
const read = path => readFileSync(path, "utf8");
const files = dir => readdirSync(dir, { recursive: true }).sort();
const socialCard = readFileSync("dist/img/social-card.png");
assert(socialCard.length >= 33 && socialCard.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")), "social-card.png: invalid PNG");
assert.equal(socialCard.readUInt32BE(16), 1200, "social-card.png width");
assert.equal(socialCard.readUInt32BE(20), 630, "social-card.png height");
assert(socialCard.equals(readFileSync("public/img/social-card.png")), "social-card.png differs from public source");
assert.equal(read("dist/favicon.svg"), read("public/favicon.svg"), "favicon.svg differs from public source");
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
  const meta = {};
  let favicon;
  const nodeText = node => node?.nodeName === "#text"
    ? node.value : (node?.childNodes ?? []).map(nodeText).join("");
  function visit(node, inArticle = false) {
    const attrs = Object.fromEntries((node.attrs ?? []).map(a => [a.name, a.value]));
    if (localizedPage && node.nodeName === "html") assert.equal(attrs.lang, locale || "en", file);
    if (localizedPage && node.nodeName === "meta" &&
        (attrs.name === "description" || attrs.property === "og:description")) {
      checkLanguage(attrs.content, locale, file + " description");
    }
    if (node.nodeName === "meta") {
      const key = attrs.property || attrs.name;
      if (key) (meta[key] ??= []).push(attrs.content);
    }
    if (node.nodeName === "link" && attrs.rel === "icon") favicon = attrs.href;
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
  assert.deepEqual(meta["og:image"], [socialImage], file + " og:image");
  assert.deepEqual(meta["og:image:width"], ["1200"], file + " og:image:width");
  assert.deepEqual(meta["og:image:height"], ["630"], file + " og:image:height");
  assert.deepEqual(meta["og:site_name"], ["Artifacts Store"], file + " og:site_name");
  assert.deepEqual(meta["twitter:card"], ["summary_large_image"], file + " twitter:card");
  assert.deepEqual(meta["twitter:image"], [socialImage], file + " twitter:image");
  assert.equal(favicon, "/favicon.svg", file + " favicon");
}
for (const [file, url] of links) {
  const path = decodeURIComponent(url.pathname).replace(/\/$/, "");
  const message = file + " → " + url.href;
  assert(ids.has(path) || statSync("dist" + path, { throwIfNoEntry: false })?.isFile(), message);
  if (url.hash) assert(ids.get(path)?.has(decodeURIComponent(url.hash.slice(1))), message);
}
for (const prefix of ["", "ja/"]) assert(read("dist/" + prefix + "llms.txt").includes("Artifacts Store"));
console.log(ids.size, "HTML pages,", links.length, "internal references,", docs.length, "locale pairs");
