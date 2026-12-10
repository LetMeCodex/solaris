import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, loadEnv, type Plugin, type ResolvedConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';

/**
 * Single source of truth for the 10 heavy static asset folders offloaded to
 * Cloudflare Pages when `VITE_ASSET_BASE_URL` is configured at build time.
 * Same-origin files (`draco/`, `basis/`, root PWA icons/manifest, Vite `assets/`,
 * and all 5 HTML entrypoints) always stay in Vercel `dist/`.
 */
const OFFLOADED_ASSET_DIRS = [
  'nasa',
  'data',
  'textures',
  'voice',
  'models',
  'report',
  'book',
  'music',
  'audio',
  'gallery',
] as const;

const PROTECTED_HTML_ENTRYPOINTS = [
  'index.html',
  'fly/index.html',
  'book/index.html',
  'report/index.html',
  'walk/index.html',
] as const;

function normalizePathKey(p: string): string {
  const resolved = path.normalize(path.resolve(p));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function walkRelativeFiles(dir: string, rootDir = dir): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkRelativeFiles(fullPath, rootDir));
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      results.push(path.relative(rootDir, fullPath));
    }
  }
  return results;
}

function removeEmptyDirs(dir: string, stopAt: string): void {
  if (!fs.existsSync(dir)) return;
  const dirKey = normalizePathKey(dir);
  const stopKey = normalizePathKey(stopAt);

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      removeEmptyDirs(path.join(dir, entry.name), stopAt);
    }
  }

  if (dirKey !== stopKey && fs.readdirSync(dir).length === 0) {
    fs.rmdirSync(dir);
  }
}

function measureDir(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  if (!fs.existsSync(dir)) return { files, bytes };

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = measureDir(fullPath);
      files += sub.files;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      files += 1;
      bytes += fs.statSync(fullPath).size;
    }
  }
  return { files, bytes };
}

function formatMB(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(2)} MB / ${(bytes / 1_048_576).toFixed(2)} MiB`;
}

function solarisSplitAssetsPlugin(assetBaseUrl: string): Plugin {
  let resolvedConfig: ResolvedConfig | null = null;

  return {
    name: 'solaris-split-assets',
    apply: 'build',
    configResolved(config) {
      resolvedConfig = config;
    },
    closeBundle() {
      if (!resolvedConfig) return;

      const publicDir = resolvedConfig.publicDir;
      const outDir = path.resolve(resolvedConfig.root, resolvedConfig.build.outDir);

      if (!publicDir || !fs.existsSync(publicDir) || !fs.existsSync(outDir)) {
        return;
      }

      // Hard safety guard: never mutate public/
      const pubKey = normalizePathKey(publicDir);
      const outKey = normalizePathKey(outDir);
      if (outKey === pubKey || outKey.startsWith(pubKey + path.sep)) {
        throw new Error(
          `[solaris-split-assets] Refusing to prune because outDir (${outDir}) overlaps publicDir (${publicDir}).`
        );
      }

      const protectedFiles = new Set(
        PROTECTED_HTML_ENTRYPOINTS.map((rel) => normalizePathKey(path.join(outDir, rel)))
      );

      let prunedFiles = 0;
      let prunedBytes = 0;

      // Prune ONLY the static files copied from the 10 offloaded public/ folders.
      // Explicitly skips all HTML entrypoints so dist/book/index.html and
      // dist/report/index.html are never deleted alongside public/book/* & public/report/*.
      for (const folder of OFFLOADED_ASSET_DIRS) {
        const srcFolder = path.join(publicDir, folder);
        const distFolder = path.join(outDir, folder);
        if (!fs.existsSync(srcFolder) || !fs.existsSync(distFolder)) continue;

        const relFiles = walkRelativeFiles(srcFolder);
        for (const relFile of relFiles) {
          const distFile = path.join(distFolder, relFile);
          if (
            protectedFiles.has(normalizePathKey(distFile)) ||
            path.basename(distFile).toLowerCase() === 'index.html'
          ) {
            continue;
          }
          if (fs.existsSync(distFile)) {
            const stat = fs.lstatSync(distFile);
            if (stat.isFile() || stat.isSymbolicLink()) {
              prunedBytes += stat.isFile() ? stat.size : 0;
              prunedFiles += 1;
              fs.unlinkSync(distFile);
            }
          }
        }

        removeEmptyDirs(distFolder, outDir);
      }

      // Remove dist/vercel.json outside GitHub Actions (public/vercel.json is kept
      // solely so the gh-pages branch keeps `deploymentEnabled.gh-pages = false`).
      let removedDistVercelJson = false;
      if (!process.env.GITHUB_ACTIONS) {
        const distVercelJson = path.join(outDir, 'vercel.json');
        if (fs.existsSync(distVercelJson) && fs.lstatSync(distVercelJson).isFile()) {
          fs.unlinkSync(distVercelJson);
          removedDistVercelJson = true;
        }
      }

      // Verify all critical same-origin build outputs survived pruning intact
      for (const rel of PROTECTED_HTML_ENTRYPOINTS) {
        const expected = path.join(outDir, rel);
        if (!fs.existsSync(expected)) {
          throw new Error(`[solaris-split-assets] Missing required HTML entrypoint after prune: ${rel}`);
        }
      }
      for (const requiredDir of ['draco', 'basis']) {
        const expected = path.join(outDir, requiredDir);
        if (!fs.existsSync(expected)) {
          throw new Error(`[solaris-split-assets] Missing required same-origin decoder directory: ${requiredDir}/`);
        }
      }

      const finalStats = measureDir(outDir);
      const underTarget = finalStats.bytes < 20_000_000;
      const statusBadge = underTarget ? 'OK (< 20 MB)' : 'WARN (>= 20 MB)';

      console.log('');
      console.log(`[solaris-split-assets] Split production build active (VITE_ASSET_BASE_URL=${assetBaseUrl})`);
      console.log(
        `  Pruned offloaded media: ${prunedFiles.toLocaleString()} files (${formatMB(prunedBytes)}) across ${OFFLOADED_ASSET_DIRS.length} folders` +
          (removedDistVercelJson ? ' + dist/vercel.json' : '')
      );
      console.log(`  Preserved entrypoints:  ${PROTECTED_HTML_ENTRYPOINTS.join(', ')}`);
      console.log(
        `  Final dist/ footprint:  ${finalStats.files.toLocaleString()} files — ${formatMB(finalStats.bytes)} [${statusBadge}]`
      );
      console.log('');
    },
  };
}

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const assetBaseUrl = (process.env.VITE_ASSET_BASE_URL ?? env.VITE_ASSET_BASE_URL ?? '').trim();
  const isSplitBuild = command === 'build' && assetBaseUrl.length > 0;

  return {
    // GitHub Pages serves the site under /solaris/; Vercel serves it at the root
    base: process.env.VERCEL ? '/' : '/solaris/',
    plugins: [
      react(),
      ...(isSplitBuild ? [solarisSplitAssetsPlugin(assetBaseUrl)] : []),
    ],
    css: {
      postcss: {
        plugins: [tailwindcss(), autoprefixer()],
      },
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    build: {
      rollupOptions: {
        // The explorer, the technical report about it, the illustrated book, the fly page, and walk
        input: {
          main: path.resolve(__dirname, 'index.html'),
          report: path.resolve(__dirname, 'report/index.html'),
          book: path.resolve(__dirname, 'book/index.html'),
          fly: path.resolve(__dirname, 'fly/index.html'),
          walk: path.resolve(__dirname, 'walk/index.html'),
        },
        output: {
          // Split the large, rarely-changing libraries into their own long-cacheable chunks
          manualChunks: {
            three: ['three'],
            react: ['react', 'react-dom'],
          },
        },
      },
    },
    server: {
      port: 5173,
      host: true,
      // Launch film & CF asset staging live alongside; their files must not reload the site
      watch: { ignored: ['**/launch-video/**', '**/.cf-assets-stage/**'] },
    },
  };
});
