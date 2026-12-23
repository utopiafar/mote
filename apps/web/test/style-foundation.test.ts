import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';

const source = new URL('../src/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, source), 'utf8');
const styles = readdirSync(source).filter(name => name.endsWith('.css') && name !== 'design-tokens.css');

function rules(css: string) {
  return [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map(match => ({selector: match[1].trim().replace(/\s+/g, ' '), body: match[2]}));
}

test('prefers-contrast: more maps hair, fill and borders to ink', () => {
  const block = read('styles.css').match(/@media \(prefers-contrast: more\)\s*\{([\s\S]*?)\n\}/)?.[1];
  assert.ok(block, 'high-contrast block');
  for (const token of ['--mote-muted','--mote-control-border','--mote-border','--mote-divider','--mote-hair','--mote-fill','--mote-sidebar-border'])
    assert.match(block, new RegExp(`${token}\\s*:\\s*var\\(--mote-ink\\)\\s*!important`), token);
  assert.match(block, /\.button:not\(\.danger\)[^}]*color:var\(--mote-primary-ink\)/);
});

test('group, divider, sidebar and row lines use hair while inputs use the control border', () => {
  const direction = read('styles.css');
  assert.match(direction, /--mote-divider\s*:\s*var\(--mote-hair\)/);
  assert.match(direction, /--mote-sidebar-border\s*:\s*var\(--mote-hair\)/);
  for (const name of styles) {
    for (const {selector, body} of rules(read(name))) {
      const control = /(^|[ ,>+~])(input|select|textarea)(?![\w-])/.test(selector.toLowerCase());
      for (const declaration of (body.match(/border(?:-(?:top|right|bottom|left|block|inline))?\s*:[^;]+/g) ?? []).filter(value => !value.trimStart().startsWith('--'))) {
        if (declaration.includes('color-mix')) continue;
        if (/\b(th|thead)\b/.test(selector.toLowerCase())) continue;
        if (control) assert.doesNotMatch(declaration, /var\(--mote-hair\)/, `${name}: ${selector}`);
        else assert.doesNotMatch(declaration, /var\(--mote-border\)/, `${name}: ${selector}`);
      }
    }
  }
});

test('sidebar navigation uses primary ink and the accent tint for selection at the reference brand scale', () => {
  const shell = read('styles.css');
  assert.match(shell, /\.sidebar nav button[^{]*\{[^}]*color:var\(--mote-ink\)/);
  assert.match(shell, /\.sidebar \[aria-current=page\] \{ background:var\(--mote-tint\); color:var\(--mote-accent\); \}/);
  assert.match(shell, /font:500 15px\/1\.2/);
  assert.match(shell, /\.app-shell\[data-navigation\] \.brand \.mote-mark \{ width:24px; height:24px; \}/);
  assert.match(shell, /\.sidebar \.brand \{[^}]*line-height:1\.2/);
});

test('secondary buttons are borderless fill controls and shapes come from the desktop radius table', () => {
  const direction = read('styles.css');
  const base = rules(direction).find(rule => rule.selector === '.button' && /background:var\(--mote-fill\)/.test(rule.body));
  assert.ok(base);
  assert.match(base.body, /background:var\(--mote-fill\)/);
  assert.match(base.body, /border:0/);
  const subtle = rules(direction).find(rule => rule.selector === '.button.subtle,.button.secondary' && /background:var\(--mote-fill\)/.test(rule.body));
  assert.ok(subtle);
  assert.match(subtle.body, /background:var\(--mote-fill\)/);
  assert.match(subtle.body, /border:0/);
  const tokens = read('design-tokens.css');
  for (const [name, value] of [['--mote-radius-control','8px'],['--mote-radius-thumb','8px'],['--mote-radius-container','12px'],['--mote-radius-panel','14px'],['--mote-radius-indicator','999px']])
    assert.match(tokens, new RegExp(`${name}: ${value}`), name);
  for (const name of styles) {
    for (const {selector, body} of rules(read(name))) {
      for (const declaration of body.match(/border-radius\s*:[^;]+/g) ?? []) {
        const value = declaration.split(':')[1].trim();
        assert.doesNotMatch(value, /^(?!0$|50%$|3px$|\.45em$)[0-9.]+px$/, `${name}: ${selector} -> ${declaration}`);
      }
    }
  }
});

test('device pairing and device workspace styles stay loaded and suppress duplicate outer back links', () => {
  const workspace = read('workspace.css');
  for (const selector of [
    '.device-pair-workspace',
    '.device-pair-center',
    '.device-pair-choices',
    '.device-pair-choice',
    '.final-devices',
    '.content[data-page=deviceConnections]>.workspace-tools',
  ]) {
    assert.ok(workspace.includes(selector), `workspace.css missing ${selector}`);
  }
  const backLink = rules(read('styles.css')).find(rule => rule.selector === '.back-link');
  assert.ok(backLink, 'styles.css missing .back-link');
  assert.match(backLink.body, /text-decoration\s*:\s*none/);
});

test('sub-page navigation, segmented tabs, notifications, workbench and insight plugins stay styled consistently', () => {
  const stylesCss = read('styles.css');
  const workspaceCss = read('workspace.css');
  const textButton = rules(stylesCss).find(rule => rule.selector === '.text-button' && /display:\s*inline-flex/.test(rule.body));
  assert.ok(textButton, 'styles.css missing .text-button');
  assert.match(textButton.body, /text-decoration\s*:\s*none/);
  assert.match(stylesCss, /\.segmented-nav button,\s*\.segmented-nav a\b/, 'segmented-nav must style anchor tabs');
  assert.match(stylesCss, /\.segmented-nav button\[aria-current=page\].*\.segmented-nav a\[aria-current=page\]/, 'segmented-nav must highlight aria-current=page tabs');
  for (const selector of [
    '.content[data-page=notifications]>.workspace-tools',
    '.assistant-workbench',
    '.declarative-list',
    '.declarative-status',
    '.declarative-detail',
    '.declarative-action',
    '.activity-summary',
    '.activity-metric',
    '.activity-filter-bar',
    '.activity-queue-heading',
    '.activity-step-row',
  ]) {
    assert.ok(workspaceCss.includes(selector), `workspace.css missing ${selector}`);
  }
  for (const file of [
    'plugins/browsing-footprint/BrowsingFootprintPage.tsx',
    'plugins/spending-ledger/SpendingLedgerPage.tsx',
    'plugins/time-allocation/TimeAllocationPage.tsx',
    'plugins/life-pulse/LifePulsePage.tsx',
    'plugins/life-pulse/PulseBriefPanel.tsx',
    'plugins/life-pulse/EvidenceDrawer.tsx',
  ]) {
    const tsx = read(file);
    assert.doesNotMatch(tsx, /\b(primary-button|secondary-button)\b/, `${file} must use Mote button classes`);
  }
});

test('Life Pulse surfaces, typography and chart colors follow the active Mote tokens', () => {
  const css = read('plugins/life-pulse/life-pulse.css');
  for (const token of ['--mote-surface', '--mote-ink', '--mote-accent', '--mote-tint', '--mote-font-mono'])
    assert.ok(css.includes(token), token);
  assert.doesNotMatch(css, /#[a-f\d]{3,8}\b|\b(?:rgb|hsl)a?\(/i);
});
