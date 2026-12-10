#!/usr/bin/env node
/**
 * Solaris Cloudflare Pages Asset Staging & Deploy Script
 *
 * Stages the exact 10 heavy static asset folders from `public/` into `.cf-assets-stage/`,
 * writes Cloudflare Pages CORS + safe Cache-Control `_headers`, runs strict preflight
 * validation (< 25 MiB per file, < 20,000 total files), and deploys to Cloudflare Pages
 * via Wrangler unless `--stage-only` is passed.
 *
 * Usage:
 *   node scripts/deploy-assets-cf.mjs [options]
 *
 * Options:
 *   --stage-only           Stage files, write `_headers`, and run preflight without deploying
 *   --project=<name>       Cloudflare Pages project name (default: $CF_ASSETS_PROJECT or "solaris-assets")
 *   --stage-dir=<path>     Staging directory path (default: <repo>/.cf-assets-stage)
 *   -h, --help             Show this help message
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Single source of truth for the 10 heavy asset folders offloaded to Cloudflare Pages.
 * Must stay aligned with `OFFLOADED_ASSET_DIRS` in `vite.config.ts`.
 */
export const OFFLOADED_ASSET_DIRS = [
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
];

const CF_MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MiB hard Cloudflare Pages cap
const CF_MAX_FILE_COUNT = 20_000; // 20,000 files hard Cloudflare Pages cap

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');
const DEFAULT_STAGE_DIR = path.join(REPO_ROOT, '.cf-assets-stage');
const DEFAULT_PROJECT = process.env.CF_ASSETS_PROJECT || 'solaris-assets';

// Safe revalidating Cache-Control (intentionally NOT `immutable` because existing
// unhashed filenames like `models/gripen.glb` are updated in place).
const CF_HEADERS_CONTENT = [
  '/*',
  '  Access-Control-Allow-Origin: *',
  '  Access-Control-Allow-Methods: GET, HEAD, OPTIONS',
  '  Cross-Origin-Resource-Policy: cross-origin',
  '  Cache-Control: public, max-age=3600, stale-while-revalidate=86400',
  '',
].join('\n');

function printHelp() {
  console.log(
    `
Solaris Cloudflare Pages Asset Deployer

Usage:
  node scripts/deploy-assets-cf.mjs [options]

Options:
  --stage-only           Stage all 10 asset folders, generate _headers, and run preflight only
  --project=<name>       Cloudflare Pages project name (default: ${DEFAULT_PROJECT})
  --stage-dir=<path>     Override staging directory (default: ${DEFAULT_STAGE_DIR})
  -h, --help             Show this help message

Offloaded folders (${OFFLOADED_ASSET_DIRS.length}):
  ${OFFLOADED_ASSET_DIRS.join(', ')}
`.trim()
  );
}

function parseArgs(argv) {
  const opts = {
    stageOnly: false,
    project: DEFAULT_PROJECT,
    stageDir: DEFAULT_STAGE_DIR,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--stage-only') {
      opts.stageOnly = true;
    } else if (arg.startsWith('--project=')) {
      opts.project = arg.slice('--project='.length).trim();
    } else if (arg === '--project') {
      opts.project = (argv[++i] ?? '').trim();
    } else if (arg.startsWith('--stage-dir=')) {
      const raw = arg.slice('--stage-dir='.length).trim();
      opts.stageDir = path.resolve(REPO_ROOT, raw);
    } else if (arg === '--stage-dir') {
      const raw = (argv[++i] ?? '').trim();
      opts.stageDir = path.resolve(REPO_ROOT, raw);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!opts.project) {
    throw new Error('Cloudflare Pages project name cannot be empty (--project=<name>).');
  }
  return opts;
}

function normalizePathKey(p) {
  const resolved = path.normalize(path.resolve(p));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function assertSafeStageDir(stageDir) {
  const resolved = path.resolve(stageDir);
  const rootOfDrive = path.parse(resolved).root;
  const key = normalizePathKey(resolved);
  const blocked = [
    normalizePathKey(rootOfDrive),
    normalizePathKey(REPO_ROOT),
    normalizePathKey(PUBLIC_DIR),
    normalizePathKey(path.join(REPO_ROOT, 'src')),
    normalizePathKey(path.join(REPO_ROOT, 'dist')),
  ];

  if (blocked.includes(key)) {
    throw new Error(`Refusing to use unsafe staging directory: ${resolved}`);
  }
}

function linkOrCopyFile(srcPath, dstPath, stats) {
  const lstat = fs.lstatSync(srcPath);
  if (lstat.isSymbolicLink()) {
    fs.copyFileSync(srcPath, dstPath);
    stats.copied += 1;
    return;
  }

  try {
    fs.linkSync(srcPath, dstPath);
    stats.hardlinked += 1;
  } catch {
    fs.copyFileSync(srcPath, dstPath);
    stats.copied += 1;
  }
}

function stageFolderRecursive(srcDir, dstDir, stats) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      stageFolderRecursive(srcPath, dstPath, stats);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      // Defensive guard: never stage an HTML entrypoint into asset folders
      if (entry.name.toLowerCase() === 'index.html') continue;
      linkOrCopyFile(srcPath, dstPath, stats);
    }
  }
}

function stageAssets(stageDir) {
  assertSafeStageDir(stageDir);
  const startMs = Date.now();

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  const stageStats = { hardlinked: 0, copied: 0, missingFolders: [] };

  for (const folder of OFFLOADED_ASSET_DIRS) {
    const srcFolder = path.join(PUBLIC_DIR, folder);
    const dstFolder = path.join(stageDir, folder);
    if (!fs.existsSync(srcFolder)) {
      stageStats.missingFolders.push(folder);
      continue;
    }
    stageFolderRecursive(srcFolder, dstFolder, stageStats);
  }

  const headersPath = path.join(stageDir, '_headers');
  fs.writeFileSync(headersPath, CF_HEADERS_CONTENT, 'utf8');

  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);
  return { ...stageStats, headersPath, elapsedSec };
}

function runPreflight(stageDir) {
  const oversized = [];
  const folderStats = new Map();
  let totalFiles = 0;
  let totalBytes = 0;
  let largestFile = { relPath: '(none)', size: 0 };

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const size = fs.statSync(fullPath).size;
        const relPath = path.relative(stageDir, fullPath).replaceAll('\\', '/');
        totalFiles += 1;
        totalBytes += size;

        const topSegment = relPath.includes('/') ? relPath.split('/')[0] : '(root)';
        const prev = folderStats.get(topSegment) ?? { files: 0, bytes: 0 };
        prev.files += 1;
        prev.bytes += size;
        folderStats.set(topSegment, prev);

        if (size > largestFile.size) {
          largestFile = { relPath, size };
        }
        if (size >= CF_MAX_FILE_BYTES) {
          oversized.push({ relPath, size });
        }
      }
    }
  }

  walk(stageDir);

  return {
    totalFiles,
    totalBytes,
    largestFile,
    oversized: oversized.sort((a, b) => b.size - a.size),
    folderStats,
  };
}

function fmtMiB(bytes) {
  return `${(bytes / 1_048_576).toFixed(2)} MiB`;
}

function fmtMB(bytes) {
  return `${(bytes / 1_000_000).toFixed(2)} MB`;
}

function printPreflightSummary(stageDir, stageInfo, preflight) {
  console.log('');
  console.log(`[deploy-assets-cf] Staged into: ${stageDir} (${stageInfo.elapsedSec}s)`);
  console.log(
    `  Transfer mode: ${stageInfo.hardlinked.toLocaleString()} hardlinked, ${stageInfo.copied.toLocaleString()} copied`
  );
  if (stageInfo.missingFolders.length > 0) {
    console.warn(`  Warning: missing public/ folders skipped: ${stageInfo.missingFolders.join(', ')}`);
  }

  console.log('  Per-folder staged breakdown:');
  for (const folder of OFFLOADED_ASSET_DIRS) {
    const row = preflight.folderStats.get(folder) ?? { files: 0, bytes: 0 };
    console.log(
      `    - ${folder.padEnd(10)} ${String(row.files).padStart(5)} files   ${fmtMiB(row.bytes).padStart(11)}`
    );
  }
  const rootRow = preflight.folderStats.get('(root)');
  if (rootRow) {
    console.log(
      `    - ${'_headers'.padEnd(10)} ${String(rootRow.files).padStart(5)} file    ${String(rootRow.bytes).padStart(7)} B`
    );
  }

  const filePct = ((preflight.totalFiles / CF_MAX_FILE_COUNT) * 100).toFixed(1);
  const largestPct = ((preflight.largestFile.size / CF_MAX_FILE_BYTES) * 100).toFixed(1);

  console.log('');
  console.log('[deploy-assets-cf] Preflight Verification:');
  console.log(
    `  Total files:  ${preflight.totalFiles.toLocaleString()} / ${CF_MAX_FILE_COUNT.toLocaleString()} (${filePct}% of Cloudflare Pages cap)`
  );
  console.log(`  Total size:   ${fmtMB(preflight.totalBytes)} (${fmtMiB(preflight.totalBytes)})`);
  console.log(
    `  Largest file: ${preflight.largestFile.relPath} — ${fmtMiB(preflight.largestFile.size)} (${largestPct}% of 25 MiB cap)`
  );
  console.log(`  Oversized:    ${preflight.oversized.length} files >= 25.00 MiB`);
  console.log(`  Headers file: ${stageInfo.headersPath}`);
  console.log('');
}

function findNpxCli() {
  const candidates = [
    // Windows standard Node layout
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    // POSIX standard Node layout
    path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function deployWithWrangler(stageDir, project) {
  const wranglerArgs = ['wrangler', 'pages', 'deploy', stageDir, `--project-name=${project}`];
  const npxCli = findNpxCli();

  console.log(
    `[deploy-assets-cf] Deploying to Cloudflare Pages project "${project}" via Wrangler...`
  );

  let res;
  if (npxCli) {
    // Calling node + npx-cli.js directly with shell:false avoids Windows quoting issues
    // when repo paths or Node install paths contain spaces.
    res = spawnSync(process.execPath, [npxCli, ...wranglerArgs], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      shell: false,
    });
  } else if (process.platform === 'win32') {
    const quoted = wranglerArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
    res = spawnSync(`npx ${quoted}`, {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      shell: true,
    });
  } else {
    res = spawnSync('npx', wranglerArgs, {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      shell: false,
    });
  }

  if (res.error || res.status !== 0) {
    console.error('');
    console.error(`[deploy-assets-cf] ERROR: Cloudflare Pages deployment failed (exit=${res.status ?? 'spawn_error'}).`);
    if (res.error) {
      console.error(`  Cause: ${res.error.message}`);
    }
    console.error('');
    console.error('  If Wrangler is not logged in (or your OAuth token expired), run:');
    console.error('    npx wrangler login');
    console.error('    npm run deploy:assets');
    console.error('');
    console.error(`  If the Cloudflare Pages project "${project}" has not been created yet, create it once:`);
    console.error(`    npx wrangler pages project create ${project} --production-branch=main`);
    console.error('');
    process.exit(typeof res.status === 'number' && res.status !== 0 ? res.status : 1);
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  if (!fs.existsSync(PUBLIC_DIR)) {
    throw new Error(`public/ directory not found at ${PUBLIC_DIR}`);
  }

  const stageInfo = stageAssets(opts.stageDir);
  const preflight = runPreflight(opts.stageDir);
  printPreflightSummary(opts.stageDir, stageInfo, preflight);

  let failed = false;
  if (preflight.oversized.length > 0) {
    failed = true;
    console.error('[deploy-assets-cf] PREFLIGHT FAILED — Files >= 25 MiB cannot be deployed to Cloudflare Pages:');
    for (const item of preflight.oversized) {
      console.error(`  - ${item.relPath}: ${fmtMiB(item.size)} (${item.size.toLocaleString()} bytes)`);
    }
    console.error('  Hint: Optimize fighter jet .glb files with: npm run assets:optimize-jet -- <path.glb>');
  }

  if (preflight.totalFiles >= CF_MAX_FILE_COUNT) {
    failed = true;
    console.error(
      `[deploy-assets-cf] PREFLIGHT FAILED — Total file count (${preflight.totalFiles.toLocaleString()}) >= Cloudflare Pages limit (${CF_MAX_FILE_COUNT.toLocaleString()}).`
    );
  }

  if (failed) {
    process.exit(1);
  }

  console.log('[deploy-assets-cf] PREFLIGHT PASSED (0 oversized files, within 20,000-file cap).');

  if (opts.stageOnly) {
    console.log('[deploy-assets-cf] --stage-only set; skipping Wrangler deploy.\n');
    return;
  }

  deployWithWrangler(opts.stageDir, opts.project);
}

try {
  main();
} catch (err) {
  console.error(`\n[deploy-assets-cf] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
