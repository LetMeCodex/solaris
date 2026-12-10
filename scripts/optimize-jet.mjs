#!/usr/bin/env node
/**
 * Solaris Fighter Jet / GLB Optimizer CLI
 *
 * Safely compresses fighter jet `.glb` assets with WebP textures (`EXT_texture_webp`)
 * and Draco geometry (`KHR_draco_mesh_compression`) while strictly preserving:
 *   - Every node name, mesh name, and material name (critical for `JetModel.ts` & `BotAircraftPool.ts`)
 *   - Scene hierarchy and local vertex coordinates / origins (critical for control-surface slicing & cockpit boxes)
 *   - Required attributes (`POSITION`, `NORMAL`, `TEXCOORD_0`) and indexed triangle topology
 *   - Cloudflare Pages 25 MiB single-file limit
 *
 * Usage:
 *   node scripts/optimize-jet.mjs <input.glb> [output.glb] [options]
 *
 * Options:
 *   --backup-dir <dir>         Backup directory outside repo (default: ../solaris-assets-originals-backup)
 *   --no-backup                Skip backing up original file
 *   --max-texture <px>         Max texture width/height in pixels (default: 2048)
 *   --webp-quality <1-100>     WebP encoding quality (default: 82)
 *   --quantize-position <bits> Draco POSITION quantization bits (default: 14)
 *   --quantize-normal <bits>   Draco NORMAL quantization bits (default: 8)
 *   --quantize-texcoord <bits> Draco TEXCOORD quantization bits (default: 12)
 *   --encode-speed <0-10>      Draco encode speed (0 = smallest, 10 = fastest; default: 0)
 *   --decode-speed <0-10>      Draco decode speed (0 = smallest, 10 = fastest; default: 2)
 *   -h, --help                 Show this help message
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLOUDFLARE_LIMIT_BYTES = 25 * 1024 * 1024; // 25 MiB hard cap
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_BACKUP_DIR = path.resolve(REPO_ROOT, '..', 'solaris-assets-originals-backup');

function printHelp() {
  console.log(`
Solaris Fighter Jet Optimizer

Usage:
  node scripts/optimize-jet.mjs <input.glb> [output.glb] [options]

Arguments:
  <input.glb>                Input .glb model path
  [output.glb]               Output .glb path (defaults to in-place update of <input.glb>)

Options:
  --backup-dir <dir>         Backup directory (default: ${DEFAULT_BACKUP_DIR})
  --no-backup                Skip backing up original file
  --max-texture <px>         Max texture dimension (default: 2048)
  --webp-quality <1-100>     WebP quality (default: 82)
  --quantize-position <bits> Draco POSITION bits (default: 14)
  --quantize-normal <bits>   Draco NORMAL bits (default: 8)
  --quantize-texcoord <bits> Draco TEXCOORD bits (default: 12)
  --encode-speed <0-10>      Draco encode speed (default: 0)
  --decode-speed <0-10>      Draco decode speed (default: 2)
  -h, --help                 Show this help
`.trim());
}

function parseArgs(argv) {
  const positional = [];
  const opts = {
    backupDir: DEFAULT_BACKUP_DIR,
    backup: true,
    maxTexture: 2048,
    webpQuality: 82,
    quantizePosition: 14,
    quantizeNormal: 8,
    quantizeTexcoord: 12,
    encodeSpeed: 0,
    decodeSpeed: 2,
    help: false,
  };

  const numArg = (flag, val, min, max) => {
    const n = Number(val);
    if (!Number.isFinite(n) || n < min || n > max) {
      throw new Error(`Invalid value for ${flag}: "${val}" (expected ${min}..${max})`);
    }
    return Math.round(n);
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (a === '--no-backup') {
      opts.backup = false;
    } else if (a === '--backup-dir') {
      opts.backupDir = path.resolve(argv[++i] ?? '');
    } else if (a === '--max-texture') {
      opts.maxTexture = numArg(a, argv[++i], 128, 8192);
    } else if (a === '--webp-quality') {
      opts.webpQuality = numArg(a, argv[++i], 1, 100);
    } else if (a === '--quantize-position') {
      opts.quantizePosition = numArg(a, argv[++i], 8, 16);
    } else if (a === '--quantize-normal') {
      opts.quantizeNormal = numArg(a, argv[++i], 6, 16);
    } else if (a === '--quantize-texcoord') {
      opts.quantizeTexcoord = numArg(a, argv[++i], 8, 16);
    } else if (a === '--encode-speed') {
      opts.encodeSpeed = numArg(a, argv[++i], 0, 10);
    } else if (a === '--decode-speed') {
      opts.decodeSpeed = numArg(a, argv[++i], 0, 10);
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown option: ${a}`);
    } else {
      positional.push(a);
    }
  }

  return { positional, opts };
}

function readGlbHeader(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67) {
    throw new Error(`Not a valid binary glTF (.glb) file: ${filePath}`);
  }
  let offset = 12;
  let json = null;
  while (offset < buf.length) {
    const chunkLen = buf.readUInt32LE(offset);
    const chunkType = buf.readUInt32LE(offset + 4);
    if (chunkType === 0x4e4f534a) {
      json = JSON.parse(buf.subarray(offset + 8, offset + 8 + chunkLen).toString('utf8'));
      break;
    }
    offset += 8 + chunkLen;
  }
  if (!json) {
    throw new Error(`Missing JSON chunk in GLB: ${filePath}`);
  }

  const imgBvs = new Set((json.images ?? []).map((img) => img.bufferView).filter((x) => x !== undefined));
  const dracoBvs = new Set();
  for (const m of json.meshes ?? []) {
    for (const p of m.primitives ?? []) {
      const ext = p.extensions?.KHR_draco_mesh_compression;
      if (ext && ext.bufferView !== undefined) dracoBvs.add(ext.bufferView);
    }
  }

  let imageBytes = 0;
  let dracoBytes = 0;
  let meshoptBytes = 0;
  let otherGeomBytes = 0;
  for (let i = 0; i < (json.bufferViews ?? []).length; i++) {
    const bv = json.bufferViews[i];
    if (imgBvs.has(i)) {
      imageBytes += bv.byteLength;
    } else if (dracoBvs.has(i)) {
      dracoBytes += bv.byteLength;
    } else if (bv.extensions?.EXT_meshopt_compression) {
      meshoptBytes += bv.extensions.EXT_meshopt_compression.byteLength;
    } else {
      otherGeomBytes += bv.byteLength;
    }
  }

  const primAttrs = [];
  for (const m of json.meshes ?? []) {
    for (const p of m.primitives ?? []) {
      primAttrs.push(Object.keys(p.attributes ?? {}).sort());
    }
  }

  return {
    fileSize: buf.length,
    extensionsUsed: json.extensionsUsed ?? [],
    extensionsRequired: json.extensionsRequired ?? [],
    nodeNames: (json.nodes ?? []).map((n) => n.name ?? ''),
    meshNames: (json.meshes ?? []).map((m) => m.name ?? ''),
    materialNames: (json.materials ?? []).map((m) => m.name ?? ''),
    imageCount: (json.images ?? []).length,
    primAttrs,
    imageBytes,
    dracoBytes,
    meshoptBytes,
    otherGeomBytes,
  };
}

function runGltfTransform(args) {
  const npxCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  const useNodeNpx = fs.existsSync(npxCli);
  const cmd = useNodeNpx ? process.execPath : 'npx';
  const cmdArgs = useNodeNpx
    ? [npxCli, '--yes', '@gltf-transform/cli', ...args]
    : ['--yes', '@gltf-transform/cli', ...args];

  const res = spawnSync(cmd, cmdArgs, {
    stdio: 'inherit',
    shell: false,
  });

  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(`gltf-transform exited with status ${res.status} (command: ${args[0]})`);
  }
}

function backupOriginal(inputPath, backupRoot) {
  const publicDir = path.join(REPO_ROOT, 'public');
  const relFromPublic = path.relative(publicDir, inputPath);
  const insidePublic = relFromPublic && !relFromPublic.startsWith('..') && !path.isAbsolute(relFromPublic);
  const backupPath = insidePublic
    ? path.join(backupRoot, relFromPublic)
    : path.join(backupRoot, path.basename(inputPath));

  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  if (fs.existsSync(backupPath)) {
    console.log(`[backup] Existing backup preserved (not overwritten): ${backupPath}`);
  } else {
    fs.copyFileSync(inputPath, backupPath);
    console.log(`[backup] Saved original to: ${backupPath}`);
  }
  return backupPath;
}

function assertExactList(label, before, after) {
  if (before.length !== after.length) {
    throw new Error(`${label} count mismatch: before=${before.length}, after=${after.length}`);
  }
  for (let i = 0; i < before.length; i++) {
    if (before[i] !== after[i]) {
      throw new Error(`${label}[${i}] mismatch: before="${before[i]}", after="${after[i]}"`);
    }
  }
}

function fmtMiB(bytes) {
  return `${(bytes / 1048576).toFixed(2)} MiB (${(bytes / 1e6).toFixed(2)} MB)`;
}

function main() {
  const { positional, opts } = parseArgs(process.argv.slice(2));
  if (opts.help || positional.length === 0) {
    printHelp();
    process.exit(opts.help ? 0 : 1);
  }

  const inputPath = path.resolve(positional[0]);
  const outputPath = path.resolve(positional[1] ?? positional[0]);

  if (!fs.existsSync(inputPath)) {
    throw new Error(`Input file not found: ${inputPath}`);
  }
  if (!inputPath.toLowerCase().endsWith('.glb') || !outputPath.toLowerCase().endsWith('.glb')) {
    throw new Error('optimize-jet.mjs operates on binary glTF (.glb) files.');
  }

  const before = readGlbHeader(inputPath);
  console.log(`\n[optimize-jet] Input:  ${inputPath}`);
  console.log(`[optimize-jet] Output: ${outputPath}`);
  console.log(
    `[optimize-jet] Before: ${fmtMiB(before.fileSize)} | nodes=${before.nodeNames.length}, meshes=${before.meshNames.length}, materials=${before.materialNames.length}, images=${before.imageCount}`
  );

  if (opts.backup) {
    backupOriginal(inputPath, opts.backupDir);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solaris-opt-jet-'));
  try {
    let cur = inputPath;
    const step = (name) => path.join(tmpDir, `${name}.glb`);

    // 1. Dequantize / decode prior meshopt or quantization cleanly without altering scene graph or names
    const needsDequant =
      before.extensionsUsed.includes('KHR_mesh_quantization') ||
      before.extensionsUsed.includes('EXT_meshopt_compression');
    if (needsDequant) {
      const next = step('01_dequant');
      console.log('[step 1/4] Dequantizing / decoding prior meshopt & quantization...');
      runGltfTransform(['dequantize', cur, next]);
      cur = next;
    }

    // 2. Cap oversized textures cleanly (Lanczos3, aspect-ratio preserved, never upscales)
    if (before.imageCount > 0) {
      const resized = step('02_resize');
      console.log(`[step 2/4] Capping textures to max ${opts.maxTexture}x${opts.maxTexture}px...`);
      runGltfTransform(['resize', cur, resized, '--width', String(opts.maxTexture), '--height', String(opts.maxTexture)]);
      cur = resized;

      // 3. Encode embedded textures to WebP (EXT_texture_webp, natively supported by Three.js GLTFLoader)
      const webpOut = step('03_webp');
      console.log(`[step 3/4] Encoding textures to WebP (quality=${opts.webpQuality}, effort=100)...`);
      runGltfTransform(['webp', cur, webpOut, '--quality', String(opts.webpQuality), '--effort', '100']);
      cur = webpOut;
    }

    // 4. Draco geometry compression (no mesh merging, no node flattening, no renaming, no simplification)
    const dracoOut = step('04_draco');
    console.log(
      `[step 4/4] Draco compressing geometry (edgebreaker, pos=${opts.quantizePosition}b, norm=${opts.quantizeNormal}b, uv=${opts.quantizeTexcoord}b, encode=${opts.encodeSpeed}, decode=${opts.decodeSpeed})...`
    );
    runGltfTransform([
      'draco',
      cur,
      dracoOut,
      '--method',
      'edgebreaker',
      '--encode-speed',
      String(opts.encodeSpeed),
      '--decode-speed',
      String(opts.decodeSpeed),
      '--quantize-position',
      String(opts.quantizePosition),
      '--quantize-normal',
      String(opts.quantizeNormal),
      '--quantize-texcoord',
      String(opts.quantizeTexcoord),
    ]);

    // Structural & size verification BEFORE replacing target output
    const after = readGlbHeader(dracoOut);
    assertExactList('Node names', before.nodeNames, after.nodeNames);
    assertExactList('Mesh names', before.meshNames, after.meshNames);
    assertExactList('Material names', before.materialNames, after.materialNames);
    if (before.primAttrs.length !== after.primAttrs.length) {
      throw new Error(`Primitive count changed: ${before.primAttrs.length} -> ${after.primAttrs.length}`);
    }
    for (let i = 0; i < before.primAttrs.length; i++) {
      for (const attr of before.primAttrs[i]) {
        if (!after.primAttrs[i].includes(attr)) {
          throw new Error(`Primitive[${i}] lost required attribute: ${attr}`);
        }
      }
    }
    if (after.fileSize >= CLOUDFLARE_LIMIT_BYTES) {
      throw new Error(
        `Output exceeds Cloudflare Pages 25 MiB limit: ${fmtMiB(after.fileSize)} >= 25.00 MiB`
      );
    }

    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.copyFileSync(dracoOut, outputPath);

    const savedBytes = before.fileSize - after.fileSize;
    const savedPct = ((savedBytes / before.fileSize) * 100).toFixed(1);
    console.log('\n[optimize-jet] SUCCESS — Structural invariants verified (0 renamed/merged meshes or materials).');
    console.log(`  Before:     ${fmtMiB(before.fileSize)} (${before.fileSize.toLocaleString()} bytes)`);
    console.log(`  After:      ${fmtMiB(after.fileSize)} (${after.fileSize.toLocaleString()} bytes)`);
    console.log(`  Saved:      ${fmtMiB(savedBytes)} (-${savedPct}%)`);
    console.log(`  Breakdown:  textures=${fmtMiB(after.imageBytes)}, draco=${fmtMiB(after.dracoBytes)}`);
    console.log(`  Extensions: used=${JSON.stringify(after.extensionsUsed)}, required=${JSON.stringify(after.extensionsRequired)}`);
    console.log(`  CF 25 MiB:  PASS (${((after.fileSize / CLOUDFLARE_LIMIT_BYTES) * 100).toFixed(1)}% of cap)\n`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (err) {
  console.error(`\n[optimize-jet] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
