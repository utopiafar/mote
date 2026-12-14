import { access, copyFile, mkdir, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateDeploymentContract, writeDeploymentContract } from '../../../scripts/deployment-contract.mjs';

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(serverRoot, '../..');
const srcRoot = join(serverRoot, 'src');
const distRoot = join(serverRoot, 'dist');

async function copyRuntimeMjs(directory) {
  const copied = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const source = join(directory, entry.name);
    if (entry.isDirectory()) {
      copied.push(...await copyRuntimeMjs(source));
      continue;
    }
    if (!entry.name.endsWith('.mjs')) continue;
    const rel = relative(srcRoot, source);
    const target = join(distRoot, rel);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
    copied.push(rel);
  }
  return copied;
}

const copied = await copyRuntimeMjs(srcRoot);
const contract = await writeDeploymentContract(join(distRoot, 'deployment-contract.json'));
validateDeploymentContract(contract);

for (const rel of ['index.js', 'app.js', 'deployment-contract.json', ...copied]) {
  await access(join(distRoot, rel));
}

// Verify the compiled server module graph resolves in pure Node (no tsx) when
// running in a full checkout (minimal Docker build stage copies scripts/ in core).
if (existsSync(join(repoRoot, 'scripts/media-workers.mjs'))) {
  const mod = await import(pathToFileURL(join(distRoot, 'app.js')).href);
  if (typeof mod.buildApp !== 'function') {
    throw new Error('Compiled apps/server/dist/app.js did not export buildApp');
  }
}
