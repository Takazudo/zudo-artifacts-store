#!/usr/bin/env bash
# Installs the pinned npm and pnpm into a private directory and puts them first on PATH.
# npm is pinned here by integrity; pnpm is pinned by package.json "packageManager" (pnpm@X+sha512.HEX).
# --npm-only skips pnpm, for the OIDC publish job, which must run as little third-party code as possible.
set -euo pipefail
npm_only=false
[[ "${1:-}" == "--npm-only" ]] && npm_only=true

NPM_VERSION=11.21.3
NPM_INTEGRITY='5Cf+jE+XctbhH/zjOOqXC+ity7eec/Tkk4Ql38tf6w+1htp2wYPHmE4c1R1Es3DY227Ac14+SLrlYJwkBicbTg=='

root=${RUNNER_TEMP:?RUNNER_TEMP is required}
dir=$(mktemp -d "$root/toolchain.XXXXXXXX")
mkdir "$dir/bin"

fetch() {
  curl --fail --silent --show-error --retry 3 --proto '=https' "$1" -o "$2"
}

fetch "https://registry.npmjs.org/npm/-/npm-$NPM_VERSION.tgz" "$dir/npm.tgz"
test "$(openssl dgst -sha512 -binary "$dir/npm.tgz" | openssl base64 -A)" = "$NPM_INTEGRITY"
mkdir "$dir/npm" && tar -xzf "$dir/npm.tgz" -C "$dir/npm" --strip-components=1
ln -s "$dir/npm/bin/npm-cli.js" "$dir/bin/npm"
ln -s "$dir/npm/bin/npx-cli.js" "$dir/bin/npx"
test "$("$dir/bin/npm" --version)" = "$NPM_VERSION"

if $npm_only; then
  test "$(node --version)" = "v$(cat .node-version)"
  echo "$dir/bin" >> "${GITHUB_PATH:?GITHUB_PATH is required}"
  echo "toolchain: node $(node --version) npm $NPM_VERSION (npm only)"
  exit 0
fi

spec=$(node -p 'require("./package.json").packageManager ?? ""')
if [[ ! "$spec" =~ ^pnpm@([0-9]+\.[0-9]+\.[0-9]+)\+sha512\.([0-9a-f]{128})$ ]]; then
  echo "package.json packageManager must be pnpm@X.Y.Z+sha512.<hex>, got '$spec'" >&2
  exit 1
fi
pnpm_version=${BASH_REMATCH[1]}
pnpm_sha512=${BASH_REMATCH[2]}
fetch "https://registry.npmjs.org/pnpm/-/pnpm-$pnpm_version.tgz" "$dir/pnpm.tgz"
test "$(openssl dgst -sha512 -r "$dir/pnpm.tgz" | cut -d' ' -f1)" = "$pnpm_sha512"
# The verified wrapper pins its native binary with exact optionalDependencies versions,
# which the pinned npm fetches with registry integrity checks.
"$dir/bin/npm" install --global --prefix "$dir/pnpm" --no-audit --no-fund --registry=https://registry.npmjs.org "$dir/pnpm.tgz"
ln -s "$dir/pnpm/bin/pnpm" "$dir/bin/pnpm"
test "$("$dir/bin/pnpm" --version)" = "$pnpm_version"

test "$(node --version)" = "v$(cat .node-version)"
echo "$dir/bin" >> "${GITHUB_PATH:?GITHUB_PATH is required}"
echo "toolchain: node $(node --version) npm $NPM_VERSION pnpm $pnpm_version"
