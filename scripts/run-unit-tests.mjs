#!/usr/bin/env node
import { build } from 'esbuild';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = mkdtempSync(path.join(tmpdir(), 'md2pdf-unit-'));

try {
  const entryPoints = readdirSync(path.join(repoRoot, 'tests'))
    .filter((f) => f.endsWith('.test.ts'))
    .sort()
    .map((f) => path.join(repoRoot, 'tests', f));

  if (entryPoints.length === 0) throw new Error('no tests/*.test.ts files found');

  await build({
    entryPoints,
    outdir: tmpDir,
    entryNames: '[name]',
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    sourcemap: false,
    logLevel: 'error',
  });

  const outFiles = readdirSync(tmpDir)
    .filter((f) => f.endsWith('.test.js'))
    .sort()
    .map((f) => path.join(tmpDir, f));

  const res = spawnSync(process.execPath, ['--test', ...outFiles], { stdio: 'inherit' });
  process.exitCode = res.status ?? 1;
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
