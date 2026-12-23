import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultSpendingViewPreferences, normalizeSpendingViewPreferences, SPENDING_WIDGET_IDS,
} from '../dist/spending-ledger.js';

test('spending layout recovery preserves valid order and fills in missing widgets', () => {
  const initial = defaultSpendingViewPreferences();
  for (const raw of [null, undefined, 'not an object', { layout: [null, {}], preset: 'obsolete', monthlyBudget: Infinity }]) {
    assert.deepEqual(normalizeSpendingViewPreferences(raw), initial);
  }
  const first = { id: 'category-donut', enabled: true, span: 'full' };
  const recovered = normalizeSpendingViewPreferences({
    preset: 'custom', layout: [first, { ...first, enabled: false }, { id: 'ai-triage', span: 8, enabled: false }],
    monthlyBudget: 20_000_000, inlineEdit: 'false', heatmapMode: 'week',
  });
  assert.equal(recovered.monthlyBudget, 10_000_000);
  assert.equal(recovered.inlineEdit, false);
  assert.equal(recovered.heatmapMode, 'month');
  assert.deepEqual(recovered.layout.filter(item => item.enabled), [first]);
  assert.deepEqual(recovered.layout[1], { id: 'ai-triage', span: 'full', enabled: false });
  assert.deepEqual(recovered.layout.map(item => item.id).sort(), [...SPENDING_WIDGET_IDS].sort());
  assert.deepEqual(normalizeSpendingViewPreferences(recovered), recovered);
  assert.equal(normalizeSpendingViewPreferences({ monthlyBudget: -10 }).monthlyBudget, 0);
});
