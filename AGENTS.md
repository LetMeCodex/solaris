# Solaris — Agent Operational Rules & Split Asset Pipeline

This file defines mandatory workflow rules and architectural guardrails for AI agents working in Solaris (`C:\Users\anish jha\.gemini\antigravity\scratch\solaris`).

---

## 1. Split Deployment Architecture

Solaris splits **application code** and **heavy static assets** across two platforms so Vercel deployments stay fast and tiny while static media gets unlimited free global CDN bandwidth:

| Layer | Host | How it deploys | Limits & Budget |
| :--- | :--- | :--- | :--- |
| **App Shell & Code** (HTML entrypoints, Vite JS/CSS/worker chunks, `/draco/`, `/basis/`, PWA icons & manifest) | **Vercel** (`https://solarises.vercel.app`) | Automatic on `git push` to `main` (with `VITE_ASSET_BASE_URL` configured in Vercel env) | `dist/` strictly **< 20 MB** when `VITE_ASSET_BASE_URL` is set |
| **Heavy Static Assets** (3D models, NASA geometry, textures, voice, music, SFX, catalog JSON, book & report media, gallery) | **Cloudflare Pages** (`https://solaris-assets.pages.dev`) | `npm run deploy:assets` (`scripts/deploy-assets-cf.mjs`) | **< 25 MiB** per single file, **< 20,000** total files |

### Exact 10 Offloaded Static Asset Folders (`public/<folder>`)
```
nasa/   data/   textures/   voice/   models/
report/ book/   music/      audio/   gallery/
```
- **Local development (`npm run dev`)**: `public/` is NEVER pruned or deleted. All assets load single-origin from `public/` with zero CDN dependency.
- **Split production build (`VITE_ASSET_BASE_URL` set)**: `vite.config.ts` (`solaris-split-assets` plugin) prunes ONLY the offloaded media files copied from those 10 folders out of `dist/` during `closeBundle`, while strictly preserving:
  - All 5 HTML entrypoints: `dist/index.html`, `dist/fly/index.html`, `dist/book/index.html`, `dist/report/index.html`, `dist/walk/index.html` (never deleting `dist/book/index.html` or `dist/report/index.html`!)
  - `dist/assets/` (Vite JS/CSS/worker bundles)
  - `dist/draco/` and `dist/basis/` (same-origin WASM/JS decoders)
  - Root favicons, PWA icons, and `manifest.webmanifest`
- **Cloudflare Pages cache headers**: `.cf-assets-stage/_headers` MUST keep:
  ```
  Cache-Control: public, max-age=3600, stale-while-revalidate=86400
  ```
  **Do NOT use `immutable`** on unhashed filenames — Anish edits existing `.glb` models (e.g. `models/gripen.glb`) in place using the same filename, and browsers must be able to pick up updates cleanly.

---

## 2. Mandatory Automated Workflow When Assets Change

Whenever **ANY** file under the 10 offloaded folders (`public/models/`, `public/nasa/`, `public/textures/`, `public/voice/`, `public/music/`, `public/audio/`, `public/data/`, `public/book/`, `public/report/`, `public/gallery/`) is added, edited, or replaced and Anish asks to **push, update, or deploy**:

1. **Optimize any new or modified fighter jet `.glb` model first**:
   ```bash
   npm run assets:optimize-jet -- public/models/<filename>.glb
   ```
   - Automatically backs up the uncompressed original outside the repo to `../solaris-assets-originals-backup/`.
   - Compresses embedded textures to WebP (`EXT_texture_webp`) and geometry with Draco (`KHR_draco_mesh_compression`).
   - Enforces zero renamed/merged nodes, meshes, or materials, preserves local vertex coordinates/origins, and fails if the result is `>= 25 MiB`.

2. **Automatically publish updated assets to Cloudflare Pages**:
   ```bash
   npm run deploy:assets
   ```
   - Stages all 10 folders into `.cf-assets-stage/`, generates `_headers`, validates `< 25 MiB` per file and `< 20,000` total files, and runs `wrangler pages deploy` using saved local Wrangler auth.
   - **If Wrangler authentication is expired, missing, or blocked in the agent environment**: stop immediately and give Anish the exact 2 commands to run in terminal:
     ```bash
     npx wrangler login
     npm run deploy:assets
     ```

3. **Commit and push code changes for Vercel (`git push`)** — only when Anish explicitly asks to push/deploy.

---

## 3. Code & Repository Guardrails

- **Always route offloaded static assets through `assetUrl(...)`** from `src/utils/assetUrl.ts` for anything inside the 10 offloaded folders (`models/`, `nasa/`, `textures/`, `voice/`, `music/`, `audio/`, `data/`, `book/`, `report/`, `gallery/`). Never concatenate raw `import.meta.env.BASE_URL` for heavy assets.
- **Keep same-origin paths on `import.meta.env.BASE_URL`** (NOT `assetUrl(...)`):
  - `/draco/` and `/basis/` decoders (WASM & workers must stay same-origin)
  - Root PWA icons, favicons, and `/manifest.webmanifest`
  - Page route links (`/`, `/fly/`, `/book/`, `/report/`, `/walk/`)
- **Never commit** to Git:
  - Uncompressed binaries `>= 25 MiB`
  - `.cf-assets-stage/` (ephemeral Cloudflare Pages staging output, gitignored)
  - `../solaris-assets-originals-backup/` or `solaris-assets-originals-backup/` (uncompressed original backups, gitignored)
- **Keep `public/vercel.json` in place**: `.github/workflows/deploy.yml` publishes `dist/` to the `gh-pages` branch, where `vercel.json` disables Vercel auto-builds of `gh-pages`. Split builds outside GitHub Actions automatically prune `dist/vercel.json`.

---

## 4. Command Reference

| Command | Purpose |
| :--- | :--- |
| `npm run dev` | Local dev server serving all assets single-origin from `public/` |
| `npm run assets:optimize-jet -- <path.glb>` | Optimize & verify a fighter jet `.glb` (backs up original outside repo) |
| `npm run assets:stage` | Stage 10 asset folders into `.cf-assets-stage/`, write `_headers`, run preflight without deploying |
| `npm run deploy:assets` | Stage, run preflight, and publish assets to Cloudflare Pages (`solaris-assets`) |
| `npm run build` | TypeScript check + Vite build (auto-prunes offloaded assets when `VITE_ASSET_BASE_URL` is set) |
