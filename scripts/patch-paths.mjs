#!/usr/bin/env node
/**
 * Patch MuseAutoApprove/work/paths.cjs to support per-account isolation via
 * MUSE_DATA_DIR and MUSE_LOG_DIR environment variables.
 */
import fs from 'node:fs';
import path from 'node:path';

const target = process.argv[2];
if (!target) {
  console.error('Usage: node patch-paths.mjs <path/to/MuseAutoApprove/work/paths.cjs>');
  process.exit(1);
}

const fullPath = path.resolve(target);
let content = fs.readFileSync(fullPath, 'utf8');

if (content.includes('MUSE_DATA_DIR')) {
  console.log('[patch-paths] Already patched:', fullPath);
  process.exit(0);
}

fs.copyFileSync(fullPath, `${fullPath}.bak`);

content = content
  .replace(
    /const DATA_DIR\s*=\s*path\.join\(ROOT,\s*['"]data['"]\);/,
    "const DATA_DIR = process.env.MUSE_DATA_DIR || path.join(ROOT, 'data');"
  )
  .replace(
    /const LOG_DIR\s*=\s*path\.join\(ROOT,\s*['"]log['"]\);/,
    "const LOG_DIR = process.env.MUSE_LOG_DIR || path.join(ROOT, 'log');"
  );

if (!content.includes('MUSE_DATA_DIR')) {
  console.error('[patch-paths] Could not find DATA_DIR pattern to patch in:', fullPath);
  process.exit(1);
}

fs.writeFileSync(fullPath, content, 'utf8');
console.log('[patch-paths] Patched successfully (backup saved to .bak):', fullPath);
