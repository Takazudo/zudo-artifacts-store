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

After packaging, run `node --test scripts/deploy.test.mjs`. This exercises
the pinned CLI against a loopback mock. The deployment script is for main
CI only. It checks the current deployment and latest main, then uses strict
mode for routine uploads. cf 1.3.0 refuses API-created Workers in strict CI.
Only the verified empty bootstrap can use its conflict override, with one
deployment, one version matching the approved fingerprint, 100% traffic
and API provenance. Never expand this exception to another version.
If Cloudflare reports a conflict or authorization failure, inspect the
reported stage with the operator. Never expose raw CLI output or API bodies.
