# Verification

Requires Node.js `>=22.18.0` and `rg` (ripgrep).

Run `npm run check` to verify TypeScript, architecture/i18n/UI lints, mobile audit, and tests.
Run `npm ci --omit=dev --ignore-scripts` to verify the production install step from `paseo-plugin.json`.
When a local path installation is present, run `paseo plugin reload email` after that production install; this catches host bundler resolution failures that `npm ci` and `tsc` do not catch.
