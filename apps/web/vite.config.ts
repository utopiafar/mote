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
const isEmbedded = () => process.env.MOTE_WEB_EMBEDDED === '1';

const hashAppearanceInit = (assetPrefix = '/'): Plugin => {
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
      return html.replace('<script src="/appearance-init.js"></script>', `<script src="${assetPrefix}${fileName}"></script>`);
    },
    generateBundle() {
      if (fileName) this.emitFile({ type: 'asset', fileName, source });
    },
  };
};

const MARKDOWN_VENDOR_RE = /\/node_modules\/(?:react-markdown|remark-[^/]+|rehype-[^/]+|micromark[^/]*|mdast-[^/]+|unist-[^/]+|hast-[^/]+|vfile[^/]*|unified|property-information|space-separated-tokens|comma-separated-tokens|decode-named-character-reference|character-entities[^/]*|bail|trough|is-plain-obj|devlop|estree-[^/]+|html-url-attributes|trim-lines|ccount|escape-string-regexp|markdown-table|longest-streak|zwitch)\//;
const REACT_VENDOR_RE = /\/node_modules\/(?:react|react-dom|scheduler)\//;
const BOOT_RE = /(?:\/(?:apps\/web\/src\/boot\.ts|packages\/shared\/(?:dist|src)\/i18n\.(?:js|ts))$|vite\/modulepreload-polyfill)/;
const SHELL_RE = new RegExp(
  [
    String.raw`\/node_modules\/lucide-react\/`,
    String.raw`\/apps\/web\/src\/(?:main|api|logger|login-handoff|session|resource-cache|offline-cache|native-bridge|PluginPageFrame|useResource|use-nav-state|navigation|route-query|workspace-route|device-route|deep-link|WorkspaceSidebar|WorkspaceNavigation|presentation|shell-primitives|Loading|quick-note-context|unsaved|import-navigation|failure-message|appearance|dialog-focus|assistant-entrypoints)\.tsx?$`,
    String.raw`\/apps\/web\/src\/features\/(?:runtime|bootstrap|registry|host|types)\.tsx?$`,
    String.raw`\/apps\/web\/src\/plugin-host\/`,
    String.raw`\/apps\/web\/src\/plugins\/default-inventory\.ts$`,
    String.raw`\/apps\/web\/src\/plugins\/ask\/chat-draft-scope\.ts$`,
    String.raw`\/apps\/web\/src\/plugins\/reader\/evidence-route\.ts$`,
    String.raw`\/apps\/web\/src\/plugins\/intake\/(?:lifecycle|import-queue|upload-part)\.ts$`,
    String.raw`\/apps\/web\/src\/plugins\/search\/GlobalRetrieval\.tsx$`,
    String.raw`\/apps\/web\/src\/plugins\/plugin-center\/(?:rescue\.tsx|pinned-pages\.ts|page\.tsx)$`,
    String.raw`\/apps\/web\/src\/plugins\/(?:[^/]+\/plugin\.tsx|(?:assistant|coding|devices|diagnostics|features|owner-questions|saved-record-views|source-material|system)\.tsx?)$`,
  ].join('|'),
);

function manualChunks(id: string): string | undefined {
  const normalized = id.replaceAll('\\', '/');
  if (BOOT_RE.test(normalized)) return 'index';
  if (REACT_VENDOR_RE.test(normalized)) return 'react-vendor';
  if (MARKDOWN_VENDOR_RE.test(normalized)) return 'markdown-vendor';
  if (SHELL_RE.test(normalized)) return 'shell';
  return undefined;
}

/** Preload the dynamically-imported shell chunk and its base stylesheet in
 * index.html so cold loads fetch them in round-trip 1 while still deferring
 * shell execution until boot.ts has initialized the active locale catalog. */
const preloadShell = (assetPrefix = '/'): Plugin => ({
  name: 'mote-preload-shell',
  apply: 'build',
  transformIndexHtml: {
    order: 'post',
    handler(html, ctx) {
      if (!ctx.bundle) return [];
      const tags: Array<{ tag: string; attrs: Record<string, string | boolean>; injectTo: 'head' }> = [];
      for (const item of Object.values(ctx.bundle)) {
        if (item.type !== 'chunk' || item.name !== 'shell') continue;
        const jsHref = `${assetPrefix}${item.fileName}`;
        if (!html.includes(`href="${jsHref}"`)) {
          tags.push({ tag: 'link', attrs: { rel: 'modulepreload', crossorigin: true, href: jsHref }, injectTo: 'head' });
        }
        const importedCss = (item as { viteMetadata?: { importedCss?: Set<string> } }).viteMetadata?.importedCss;
        if (importedCss) {
          for (const css of importedCss) {
            const cssHref = `${assetPrefix}${css}`;
            if (!html.includes(`href="${cssHref}"`)) {
              tags.push({ tag: 'link', attrs: { rel: 'stylesheet', crossorigin: true, href: cssHref }, injectTo: 'head' });
            }
          }
        }
        for (const dep of item.imports) {
          const depHref = `${assetPrefix}${dep}`;
          if (!html.includes(`href="${depHref}"`) && !html.includes(`src="${depHref}"`)) {
            tags.push({ tag: 'link', attrs: { rel: 'modulepreload', crossorigin: true, href: depHref }, injectTo: 'head' });
          }
        }
      }
      return tags;
    },
  },
});

const plugins = (embedded: boolean) => {
  const prefix = embedded ? './' : '/';
  return [
    react(),
    hashAppearanceInit(prefix),
    preloadShell(prefix),
    {name:'mote-build-identity', generateBundle(this: {emitFile: (file: {type:'asset';fileName:string;source:string})=>void}) {this.emitFile({type:'asset',fileName:'build-info.json',source:JSON.stringify({version, embedded})});}},
    ...(embedded ? [] : [precompress()]),
  ];
};
const buildConfig = (embedded: boolean) => ({
  outDir: embedded ? 'dist-embedded' : 'dist',
  rollupOptions: { output: { manualChunks } },
});

export default defineConfig(({ command }) => {
  const embedded = command !== 'serve' && isEmbedded();
  if (command !== 'serve') {
    return {
      ...(embedded ? { base: './' } : {}),
      plugins: plugins(embedded),
      build: buildConfig(embedded),
      define: {__MOTE_WEB_VERSION__: JSON.stringify(version)},
    };
  }
  if (!process.env.MOTE_CONFIG_FILE) throw new Error('Start the development UI through npm run dev or mote exec with an explicit dev/test profile');
  const { env } = loadEnvironment(fileURLToPath(new URL('../../', import.meta.url)));
  if (!['dev', 'test'].includes(env.MOTE_PROFILE ?? '')) throw new Error('Development UI requires an isolated dev/test YAML profile');
  const port = Number(env.MOTE_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 47832) throw new Error('Development proxy requires its isolated dev/test central port');
  // Only the server-side proxy sees this setting; no MOTE token or model key is injected into the browser bundle.
  return { plugins: plugins(false), build: buildConfig(false), define: {__MOTE_WEB_VERSION__: JSON.stringify(version)}, server: { port: env.MOTE_PROFILE === 'test' ? 5174 : 5173, strictPort: true, proxy: { '/api': `http://127.0.0.1:${port}` } } };
});
