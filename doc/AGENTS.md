# Documentation

Use the repository Node and pnpm pins. From doc/ run:

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm build
pnpm check:html
pnpm check:site
pnpm package:production
pnpm exec playwright install --only-shell chromium
pnpm preview
```

In another terminal in doc/ run `node scripts/smoke.mjs`, `node scripts/browser.mjs`
and `node scripts/screens.mjs`. Add `--editor` to the last command for the
public comparison. Review the screenshot pairs before merging.

Keep English and Japanese MDX paths, examples and sidebar positions aligned.
Use package routes and theme imports. The npm library is a dev-only fixture
for testing the published examples. Root CHANGELOG.md owns release history.

The static build includes the search index, browser modules and 404.html.
The Cloudflare build output utilities package dist/ without a Worker bundle.
The local simulator requires a placeholder handler that fails if invoked.
It is never packaged. Leave domain management outside CI and workers.dev
and previews disabled. After checking main, the Documentation workflow
deploys the validated package on main push or main dispatch only with
CF_WORKERS_DEPLOY=true and the two repository secrets. To recover, run
the workflow on current main. Verify the live site with
`node scripts/smoke.mjs --live` from the matching build.
