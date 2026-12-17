#!/usr/bin/env node
/** Builds the embedded offline Central Web bundle (`apps/web/dist-embedded`)
 * and mirrors it into the Android and iOS local resource directories so both
 * mobile apps boot the Central Web shell instantaneously with zero public
 * network round-trips. */
import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const webDir = join(repoRoot, 'apps/web');
const embeddedDir = join(webDir, 'dist-embedded');
const androidTarget = join(repoRoot, 'apps/android/app/src/main/assets/mote-web');
const iosTarget = join(repoRoot, 'apps/ios/App/Resources/mote-web');

const args = new Set(process.argv.slice(2));
const skipBuild = args.has('--skip-build');
const onlyAndroid = args.has('--android');
const onlyIos = args.has('--ios');
const copyAndroid = !onlyIos;
const copyIos = !onlyAndroid;

if (!skipBuild || !existsSync(join(embeddedDir, 'index.html'))) {
  execSync('npm run build:embedded -w @mote/web', { cwd: repoRoot, stdio: 'inherit' });
}

const indexPath = join(embeddedDir, 'index.html');
if (!existsSync(indexPath)) {
  throw new Error(`Missing embedded bundle index: ${indexPath}`);
}

const html = readFileSync(indexPath, 'utf8');
if (/(?:src|href)="https?:\/\//i.test(html)) {
  throw new Error('Embedded Web bundle must not reference external http(s) assets');
}
if (!html.includes('viewport-fit=cover')) {
  throw new Error('Embedded Web bundle index.html must include viewport-fit=cover');
}

function countFiles(dir) {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    count += entry.isDirectory() ? countFiles(full) : 1;
  }
  return count;
}

function mirror(dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  cpSync(embeddedDir, dest, { recursive: true });
}

const targets = [];
if (copyAndroid) {
  mirror(androidTarget);
  targets.push(`android=${androidTarget}`);
}
if (copyIos) {
  mirror(iosTarget);
  targets.push(`ios=${iosTarget}`);
}

const buildInfo = existsSync(join(embeddedDir, 'build-info.json'))
  ? JSON.parse(readFileSync(join(embeddedDir, 'build-info.json'), 'utf8'))
  : { version: 'unknown', embedded: true };
const summary = { ...buildInfo, files: countFiles(embeddedDir), bundledAt: new Date().toISOString() };
if (copyAndroid) writeFileSync(join(androidTarget, 'bundle-manifest.json'), JSON.stringify(summary, null, 2) + '\n');
if (copyIos) writeFileSync(join(iosTarget, 'bundle-manifest.json'), JSON.stringify(summary, null, 2) + '\n');

console.log(`bundle-mobile-web ok (v${summary.version}, ${summary.files} files): ${targets.join(', ')}`);
