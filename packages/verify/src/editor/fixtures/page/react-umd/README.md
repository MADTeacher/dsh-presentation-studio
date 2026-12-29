# Vendored React UMD — test-only fixture (T4.7a full-page browser stand)

These files are **not a package dependency** and are not part of `@madteacher/dsh-presentation-studio`.
They exist only so the Playwright full-page stand (`editor-page.browser.test.ts`)
can mount the real `PresentationsPage` with the real `dist/client.js`:

- `dist/client.js` is a lazy-CJS module that requires `react` and `react-dom`
  from the DSH module table — at runtime in DSH, React comes from that table
  (the bundle never embeds React). The repository itself deliberately declares
  no `react`/`react-dom` dependencies (ADR-07 / `direct-deps.allowlist.json`),
  so the browser stand loads these UMD builds via `<script>` tags and passes
  the globals as `require('react')` / `require('react-dom')`.
- **Source:** official npm packages `react@18.3.1` and `react-dom@18.3.1`
  (MIT), files `umd/react.production.min.js` and `umd/react-dom.production.min.js`.
  Extracted from a throw-away `pnpm add react@18.3.1 react-dom@18.3.1` outside
  the workspace; nothing was added to `package.json`, `pnpm-lock.yaml`,
  `direct-deps.allowlist.json` or ADR-07.
- **License:** MIT — `LICENSE` is the React package `LICENSE` (Copyright (c)
  Facebook, Inc. and its affiliates); the `@license React` headers inside both
  minified files are preserved. The only modification is a one-line
  `/* eslint-disable */` banner prepended so `eslint .` does not lint vendored
  minified third-party code (this is why the fixture hashes differ from npm).

## Versions and hashes (SHA-256)

| file | bytes | sha256 (npm, without banner) | sha256 (this fixture) |
|---|---|---|---|
| `react.production.min.js` | 10 751 | `d949f1c3687aedadcedac85261865f29b17cd273997e7f6b2bfc53b2f9d4c4dd` | `9e0250cbd5c784db94ccdaf04c5340491b74b37f2c5a9af361b8171ecc8cb96a` |
| `react-dom.production.min.js` | 131 835 | `35f4f974f4b2bcd44da73963347f8952e341f83909e4498227d4e26b98f66f0d` | `91542c5a9c86cdc17bb84e50762717dbd6a9bdafec50d4aec09163791ab4e4b1` |
| `LICENSE` | 1 086 | `52412d7bc7ce4157ea628bbaacb8829e0a9cb3c58f57f99176126bc8cf2bfc85` | same |

`editor-page.browser.test.ts` reads exactly these files; CI/offline runs need no
network access and no global React installation. If the stand is ever run with a
different React copy the page API used by the client (`React.createElement`,
hooks, `ReactDOM.createPortal`, `ReactDOM.createRoot`) is the same public API
DSH provides.
