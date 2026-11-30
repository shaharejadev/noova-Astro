# Noova (Astro)

Static Astro build of the Noova landing page, synced from the WordPress theme.

| Path | Content |
| --- | --- |
| `src/layouts`, `src/components`, `src/pages` | Markup rebuilt from the WordPress templates |
| `src/styles` | Theme CSS (`framework`, `css-motion`, `site`) |
| `src/assets/fonts` | Plus Jakarta Sans (variable, latin) |
| `public/images` | Page images, copied unchanged |
| `public/js` | Theme JavaScript, copied unchanged |
| `scripts/obfuscate-css.mjs` | Post-build step that hashes class and custom property names |
| `.wp-sync.json` | WordPress commit this repo was last synced from |

## Build

```sh
npm install
OBF_SALT=<secret string> npm run build
```

`npm run build` runs `astro build`, then `scripts/obfuscate-css.mjs`. The script replaces class and
custom property names in `dist/` with short salted hashes and minifies the CSS. It reads the salt from
`OBF_SALT` and stops the build when it is missing. Names that the JavaScript reads as strings are kept
as they are. The old-to-new map is written to `.obfuscation/map.json` (git-ignored).

The canonical URL and structured data use `VERCEL_PROJECT_PRODUCTION_URL` at build time and fall back
to `http://localhost:4321` locally.
