import { createHash } from 'node:crypto';
import { defineConfig, type Plugin } from "vite";
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync, constants } from 'node:zlib';
import react from "@vitejs/plugin-react";
import { fileURLToPath } from 'node:url';
import { loadEnvironment } from '@mote/shared/environment';

const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version as string;
const compressible = /\.(js|css|html|svg|json)$/;
const precompress = (): Plugin => ({name:'mote-precompress', apply:'build', writeBundle(options) {
  const root = options.dir ?? fileURLToPath(new URL('./dist', import.meta.url));
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (!compressible.test(entry.name)) continue;
      const source = readFileSync(path);
      if (source.length < 1024) continue;
      writeFileSync(path + '.br', brotliCompressSync(source, {params: {[constants.BROTLI_PARAM_QUALITY]: 11}}));
      writeFileSync(path + '.gz', gzipSync(source, {level: 9}));
    }
  };
  walk(root);
}});

/** Emit a content-hashed copy of public/appearance-init.js under /assets/ so
 * browsers cache it with immutable headers while keeping script-src 'self' CSP
 * and leaving the checked public/appearance-init.js file byte-identical. */
const hashAppearanceInit = (): Plugin => {
  const sourcePath = fileURLToPath(new URL('./public/appearance-init.js', import.meta.url));
  let fileName = '';
  let source = '';
  return {
    name: 'mote-hash-appearance-init',
    apply: 'build',
    buildStart() {
      source = readFileSync(sourcePath, 'utf8');
      const digest = createHash('sha256').update(source).digest('hex').slice(0, 8);
      fileName = `assets/appearance-init-${digest}.js`;
    },
    transformIndexHtml(html) {
      if (!fileName) return html;
      return html.replace('<script src="/appearance-init.js"></script>', `<script src="/${fileName}"></script>`);
    },
    generateBundle() {
      if (fileName) this.emitFile({ type: 'asset', fileName, source });
    },
  };
};

const MARKDOWN_VENDOR_RE = /\/node_modules\/(?:react-markdown|remark-[^/]+|rehype-[^/]+|micromark[^/]*|mdast-[^/]+|unist-[^/]+|hast-[^/]+|vfile[^/]*|unified|property-information|space-separated-tokens|comma-separated-tokens|decode-named-character-reference|character-entities[^/]*|bail|trough|is-plain-obj|devlop|estree-[^/]+|html-url-attributes|trim-lines|ccount|escape-string-regexp|markdown-table|longest-streak|zwitch)\//;
const REACT_VENDOR_RE = /\/node_modules\/(?:react|react-dom|scheduler)\//;
const ICONS_VENDOR_RE = /\/node_modules\/lucide-react\//;
const PLUGIN_MANIFEST_RE = /\/apps\/web\/src\/plugins\/(?:[^/]+\/plugin\.tsx|(?:assistant|coding|devices|diagnostics|features|owner-questions|saved-record-views|source-material|system)\.tsx?)$/;

function manualChunks(id: string): string | undefined {
  const normalized = id.replaceAll('\\', '/');
  if (REACT_VENDOR_RE.test(normalized)) return 'react-vendor';
  if (ICONS_VENDOR_RE.test(normalized)) return 'icons-vendor';
  if (MARKDOWN_VENDOR_RE.test(normalized)) return 'markdown-vendor';
  if (PLUGIN_MANIFEST_RE.test(normalized)) return 'plugin-manifests';
  return undefined;
}

const plugins = () => [
  react(),
  hashAppearanceInit(),
  {name:'mote-build-identity', generateBundle(this: {emitFile: (file: {type:'asset';fileName:string;source:string})=>void}) {this.emitFile({type:'asset',fileName:'build-info.json',source:JSON.stringify({version})});}},
  precompress(),
];
const build = { rollupOptions: { output: { manualChunks } } };

export default defineConfig(({ command }) => {
  if (command !== 'serve') return { plugins: plugins(), build, define: {__MOTE_WEB_VERSION__: JSON.stringify(version)} };
  if (!process.env.MOTE_CONFIG_FILE) throw new Error('Start the development UI through npm run dev or mote exec with an explicit dev/test profile');
  const { env } = loadEnvironment(fileURLToPath(new URL('../../', import.meta.url)));
  if (!['dev', 'test'].includes(env.MOTE_PROFILE ?? '')) throw new Error('Development UI requires an isolated dev/test YAML profile');
  const port = Number(env.MOTE_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 47832) throw new Error('Development proxy requires its isolated dev/test central port');
  // Only the server-side proxy sees this setting; no MOTE token or model key is injected into the browser bundle.
  return { plugins: plugins(), build, define: {__MOTE_WEB_VERSION__: JSON.stringify(version)}, server: { port: env.MOTE_PROFILE === 'test' ? 5174 : 5173, strictPort: true, proxy: { '/api': `http://127.0.0.1:${port}` } } };
});
