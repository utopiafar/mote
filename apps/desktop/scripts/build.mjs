import { build } from 'esbuild';
import { copyFile, cp, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';

await mkdir('dist', { recursive: true });
await build({entryPoints:['src/ui-bootstrap.ts'],outfile:'dist/ui-bundle.js',bundle:true,platform:'browser',target:'chrome130',format:'iife',charset:'utf8',minifyWhitespace:true,minifySyntax:true});
// A sandboxed preload cannot require arbitrary relative modules. Bundle the
// inventory-backed bridge so the channel constants stay one source while the
// renderer still receives only the declared owner API.
await build({entryPoints:['src/preload.ts'],outfile:'dist/preload.js',bundle:true,platform:'node',target:'node22',format:'cjs',charset:'utf8',external:['electron']});
// The Central window gets a separate bridge with no local product API.
await build({entryPoints:['src/central-window-preload.ts'],outfile:'dist/central-window-preload.js',bundle:true,platform:'node',target:'node22',format:'cjs',charset:'utf8',external:['electron']});

for (const entry of await readdir('src', { withFileTypes: true })) {
  if (entry.isFile() && /\.(?:html|css|js)$/.test(entry.name)) {
    await copyFile(`src/${entry.name}`, `dist/${entry.name}`);
  }
}
await cp('resources/tray', 'dist/resources/tray', { recursive: true });
await mkdir('native/bin', { recursive: true });

async function isFresh(outputPath, inputPaths, targetMarkerPath, expectedTarget) {
  if (process.env.MOTE_FORCE_NATIVE === '1') return false;
  try {
    const [outStat, marker] = await Promise.all([
      stat(outputPath),
      readFile(targetMarkerPath, 'utf8'),
    ]);
    if (marker.trim() !== expectedTarget) return false;
    const inputs = await Promise.all(inputPaths.map(path => stat(path)));
    return inputs.every(info => info.mtimeMs <= outStat.mtimeMs);
  } catch {
    return false;
  }
}

if (process.platform === 'darwin') {
  const target = `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macos13.3`;
  const targetMarker = 'native/bin/.swift-target';
  const helperSources = [
    'native/MoteHelper.swift',
    'native/WindowIdentity.swift',
    'native/StructuredCapture.swift',
    'native/MeetingAudio.swift',
    'native/ScreenCapture.swift',
    'native/NativeDaemon.swift',
  ];
  const updaterSources = ['native/MoteUpdater.swift'];
  const iconSources = ['scripts/generate-brand-icons.swift'];

  let rebuiltAny = false;
  if (!await isFresh('native/bin/mote-helper', [...helperSources, 'scripts/build.mjs'], targetMarker, target)) {
    const result = spawnSync('swiftc', ['-O', '-target', target, ...helperSources, '-module-cache-path', 'native/bin/swift-module-cache', '-o', 'native/bin/mote-helper'], { stdio: 'inherit' });
    if (result.status !== 0) process.exit(result.status ?? 1);
    rebuiltAny = true;
  }
  if (!await isFresh('native/bin/mote-updater', [...updaterSources, 'scripts/build.mjs'], targetMarker, target)) {
    const updater = spawnSync('swiftc', ['-O', '-target', target, ...updaterSources, '-module-cache-path', 'native/bin/swift-module-cache', '-o', 'native/bin/mote-updater'], { stdio: 'inherit' });
    if (updater.status !== 0) process.exit(updater.status ?? 1);
    rebuiltAny = true;
  }
  if (!await isFresh('native/bin/mote.icns', [...iconSources, 'scripts/build.mjs'], targetMarker, target)) {
    for (const [command, args] of [
      ['swift', ['-module-cache-path', 'native/bin/swift-module-cache', 'scripts/generate-brand-icons.swift', 'mac', 'native/bin/mote.iconset']],
      ['iconutil', ['-c', 'icns', '-o', 'native/bin/mote.icns', 'native/bin/mote.iconset']],
    ]) {
      const icon = spawnSync(command, args, { stdio: 'inherit' });
      if (icon.status !== 0) process.exit(icon.status ?? 1);
    }
    rebuiltAny = true;
  }
  if (rebuiltAny) {
    await writeFile(targetMarker, `${target}\n`, 'utf8');
  }
} else {
  process.stdout.write('macOS native capture helper skipped; collection requires macOS in this MVP.\n');
}
