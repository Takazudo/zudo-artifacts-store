import { defineConfig } from "@takazudo/zfb/config";
import { zudoDoc } from "@takazudo/zudo-doc/config";

const mark = "/img/brand/zudo-artifacts-store-08.svg";
const install = "```sh\nnpm install @takazudo/zudo-artifacts-store@0.1.0\n```";

export default defineConfig(
  zudoDoc({
    siteName: "Artifacts Store",
    siteDescription: "Save explicit checkpoints as Git commits in Cloudflare Artifacts. Keep drafts in your database and deliver history in the background.",
    siteUrl: "https://zudo-artifacts-store.zudolab.dev",
    base: "/",
    githubUrl: "https://github.com/Takazudo/zudo-artifacts-store",
    logo: mark,
    headerBrand: { icon: mark },
    favicon: { svg: "/favicon.svg" },
    metaTags: {
      description: true,
      keywords: false,
      ogImage: "/img/social-card.png",
      ogSiteName: true,
      twitterCard: "summary_large_image",
    },
    home: {
      wide: true,
      introMarkdown: `Install the package to try a checkpoint in memory. No cloud account is needed.

${install}`,
    },
    locales: {
      ja: {
        label: "JA",
        dir: "src/content/docs-ja",
        description: "下書きはアプリのデータベースに保存し、利用者が明示的に残したチェックポイントだけをバックグラウンドで Cloudflare Artifacts に Git コミットとして記録します。",
        introMarkdown: `パッケージをインストールして、メモリ上でチェックポイントの配信を試せます。クラウドのアカウントは不要です。

${install}`,
      },
    },
    llmsTxt: true,
    cjkFriendly: true,
    sidebarResizer: true,
    sidebarToggle: true,
    tocToggle: true,
    dynamicPageTransition: true,
    footer: { links: [], copyright: "Copyright © 2026 Takeshi Takatsudo. Built with zudo-doc." },
    chromeBindingsModule: "./src/chrome-bindings.ts",
    siteTreeNavSecondary: ["changelog"],
    translations: {
      ja: {
        "nav.gettingStarted": "はじめに",
        "nav.guides": "使い方",
        "nav.reference": "API リファレンス",
      },
    },
    headerNav: [
      { label: "Getting Started", labelKey: "nav.gettingStarted", path: "/docs/getting-started", categoryMatch: "getting-started" },
      { label: "Guides", labelKey: "nav.guides", path: "/docs/guides", categoryMatch: "guides" },
      { label: "Reference", labelKey: "nav.reference", path: "/docs/reference", categoryMatch: "reference" },
      { label: "Changelog", path: "/docs/changelog", categoryMatch: "changelog" },
    ],
    headerRightItems: [
      { type: "component", component: "github-link" },
      { type: "component", component: "theme-toggle" },
      { type: "component", component: "search" },
      { type: "component", component: "language-switcher" },
    ],
  }),
);
