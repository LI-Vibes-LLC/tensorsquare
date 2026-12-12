# TensorBank branding

These are the master files. ChatGPT made them from the chosen interlocking-vault
design. "Dark" files are for dark backgrounds (`#0b0d10`), "light" files for white.

| File | Description |
|---|---|
| `tensorbank-icon-simple-{dark,light}.svg` | Flat mark, vector. Fill `#24baff` (dark) or `#1256be` (light). |
| `tensorbank-icon-simple-{dark,light}.png` | The same mark, 1024 × 1024 |
| `tensorbank-icon-main-{dark,light}.png` | Detailed binary-texture mark, 1024 × 1024. Not usable below about 64 px. |
| `tensorbank-wordmark-{dark,light}.png` | Mark plus lettering, 1600 × 400 |

## Where the app uses them

The web copies are in `apps/web/public/brand/`. The 800 × 200 wordmarks, the 256 px main icons,
`favicon-32.png` and `apple-touch-icon.png` (180 px, on `#0b0d10`) were all resized from these
masters.

The mark's paths are inlined in three places:

- `apps/web/src/components/Logo.tsx`: the sidebar mark, which follows the theme through `--brand`;
- `apps/web/public/favicon.svg`: switches colour with `prefers-color-scheme`;
- `apps/server/src/auth/pages.ts`: the approval page.

If the mark changes, update all three.
