# Artifacts Store docs brand

The docs site uses the approved 08 mark. Header and hero artwork stay in
`public/img/brand/`. This directory owns the Open Graph source and the
renderer that writes the committed social card.

## Files

| File | Contents |
| --- | --- |
| `source/social-card.svg` | Approved 1200 × 630 path-only social card (`10-checksum-grid`) |
| `source/render-social-card.cjs` | Rasterizes the SVG to `public/img/social-card.png` |
| `../public/img/social-card.png` | 1200 × 630 opaque PNG used for `og:image` and `twitter:image` |
| `../public/favicon.svg` | `#111111`, or `#ffffff` under `prefers-color-scheme: dark` |

The site commits only the SVG favicon. Raster favicons are not part of this
docs tree.

## Regenerating the social card

Normal docs builds use the committed PNG and need none of these tools.
Install the optional rendering tools into a temporary directory, then run
the renderer from `doc/`:

```sh
social_tools="$(mktemp -d)"
npm install --prefix "$social_tools" --no-save --package-lock=false \
  @resvg/resvg-js@2.6.2 sharp@0.35.6
NODE_PATH="$social_tools/node_modules" node brand/source/render-social-card.cjs
```

The renderer reads `source/social-card.svg`, rasterizes it at 3600 px wide
with resvg, then uses sharp to remove the alpha channel, resize to 1200 px
wide and encode the opaque PNG at compression level 9. Regenerating the
approved SVG should match the committed PNG byte for byte.
