#!/usr/bin/env node
// Deterministic release packaging for P051 WarmupMap (T014).
// Builds release/source-release.zip from the tracked files of a source commit
// (git ls-tree + git show, so the zip is byte-identical for the same commit),
// plus SOURCE_MANIFEST.csv, SHA256SUMS.txt and RELEASE_MANIFEST.json.
// Determinism: sorted paths, fixed DOS timestamp (1980-01-01), fixed
// compression (zlib deflate level 9), no extra fields, fixed external attrs.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const releaseDir = join(root, 'release');
mkdirSync(releaseDir, { recursive: true });

const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' })
  .split('\n').filter((l) => l.trim() && !l.includes('release/'));
if (dirty.length) { console.error('Working tree not clean (outside release/):\n' + dirty.join('\n')); process.exit(1); }

const paths = execFileSync('git', ['ls-tree', '-r', '--name-only', sourceCommit], { cwd: root, encoding: 'utf8' })
  .split('\n').filter(Boolean).filter((p) => !p.startsWith('release/')).sort();

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
// CRC-32 (IEEE)
const crcTable = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

const DOS_TIME = 0, DOS_DATE = ((1980 - 1980) << 9) | (1 << 5) | 1; // 1980-01-01 00:00:00
const entries = [];
for (const p of paths) {
  const data = execFileSync('git', ['show', `${sourceCommit}:${p}`], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  entries.push({ path: p, data, sha256: sha256(data), crc: crc32(data) });
}

function buildZip(list) {
  const chunks = []; const central = []; let offset = 0;
  for (const e of list) {
    const name = Buffer.from(e.path, 'utf8');
    const compressed = deflateRawSync(e.data, { level: 9 });
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8); local.writeUInt16LE(DOS_TIME, 10); local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(e.crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    chunks.push(local, name, compressed);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(8, 10); cen.writeUInt16LE(DOS_TIME, 12); cen.writeUInt16LE(DOS_DATE, 14);
    cen.writeUInt32LE(e.crc, 16); cen.writeUInt32LE(compressed.length, 20); cen.writeUInt32LE(e.data.length, 24);
    cen.writeUInt16LE(name.length, 28); cen.writeUInt32LE((0o100644 << 16) >>> 0, 38); cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += 30 + name.length + compressed.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(list.length, 8); end.writeUInt16LE(list.length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}

const zip1 = buildZip(entries);
const zip2 = buildZip(entries);
const zipSha = sha256(zip1);
if (sha256(zip2) !== zipSha) { console.error('NON-DETERMINISTIC ZIP'); process.exit(1); }
writeFileSync(join(releaseDir, 'source-release.zip'), zip1);
// Re-read from disk and assert byte identity.
if (sha256(readFileSync(join(releaseDir, 'source-release.zip'))) !== zipSha) { console.error('ZIP REREAD MISMATCH'); process.exit(1); }

const totalBytes = entries.reduce((s, e) => s + e.data.length, 0);
const csv = ['path,bytes,sha256', ...entries.map((e) => `${e.path},${e.data.length},${e.sha256}`)].join('\n') + '\n';
writeFileSync(join(releaseDir, 'SOURCE_MANIFEST.csv'), csv);
writeFileSync(join(releaseDir, 'SHA256SUMS.txt'), entries.map((e) => `${e.sha256}  ${e.path}`).join('\n') + '\n');

// Manifest assertion: recompute every file hash from git and compare to manifest rows.
for (const e of entries) {
  const again = execFileSync('git', ['show', `${sourceCommit}:${e.path}`], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  if (sha256(again) !== e.sha256 || again.length !== e.data.length) { console.error('MANIFEST MISMATCH: ' + e.path); process.exit(1); }
}

const manifest = {
  project: 'P051', slug: 'warmupmap', spec_version: '1.0.0',
  source_commit: sourceCommit,
  file_count: entries.length,
  total_source_bytes: totalBytes,
  zip_file: 'source-release.zip',
  zip_bytes: zip1.length,
  zip_sha256: zipSha,
  zip_sha256_second_run: sha256(zip2),
  deterministic_double_pack: zipSha === sha256(zip2),
  generated_at: new Date().toISOString(),
  tool: { node: process.version, script: 'scripts/build_release.mjs', compression: 'zlib deflateRaw level 9', dos_timestamp: '1980-01-01T00:00:00' },
  excluded: ['release/ (self)', 'node_modules/ (untracked)', 'dist/ (untracked build output; regenerated by npm run build)'],
};
writeFileSync(join(releaseDir, 'RELEASE_MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify(manifest, null, 2));
console.log(`OK source_commit=${sourceCommit} files=${entries.length} zip_sha256=${zipSha} zip_bytes=${zip1.length}`);
