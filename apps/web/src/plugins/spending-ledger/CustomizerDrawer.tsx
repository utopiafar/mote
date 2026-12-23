import { useState } from 'react';
import { ArrowDown, ArrowUp, Columns2, EyeOff, GripVertical, PanelTop, RotateCcw } from 'lucide-react';
import { moteText } from '@mote/shared/i18n';
import { defaultSpendingViewPreferences, spendingPresetLayout, type SpendingWidgetId } from '@mote/shared/spending-ledger';
import { moveWidget, pairedWidgets, presetNames, widgets, type Preferences, type Widget } from './types-and-model';
import { Panel } from './Controls';

type Editor = { prefs: Preferences; save: (prefs: Preferences) => void };

function Switch({ name, checked, toggle }: { name: string; checked: boolean; toggle: () => void }) {
  return <button className="sp-switch" role="switch" aria-label={name} aria-checked={checked} onClick={toggle} />;
}

export function WidgetTools({ item, prefs, save, inline }: Editor & { item: Widget; inline?: boolean }) {
  const { layout } = prefs;
  const list = inline ? layout.filter(w => w.enabled) : layout;
  const index = list.indexOf(item);
  const title = widgets()[item.id].title;
  const change = (next: Widget[]) => save({ ...prefs, preset: 'custom', layout: next });
  const update = (next: Widget) => change(layout.map(w => w.id === item.id ? next : w));
  const move = (offset: number) => change(moveWidget(layout, item.id, list[index + offset].id, offset > 0));
  const half = item.span === 'half';
  const toggle = () => update({ ...item, enabled: !item.enabled });
  return <div className={inline ? 'sp-inline sp-flex' : 'sp-flex sp-widget-tools'}>
    {inline && <small>{index + 1} / {list.length}</small>}
    <button disabled={!index} aria-label={moteText('上移{0}', title)} onClick={() => move(-1)}><ArrowUp size={15} /></button>
    <button disabled={index === list.length - 1} aria-label={moteText('下移{0}', title)} onClick={() => move(1)}><ArrowDown size={15} /></button>
    <button className="sp-width" aria-label={half ? moteText('{0}切换到通栏', title) : moteText('{0}切换到半宽', title)}
      onClick={() => update({ ...item, span: half ? 'full' : 'half' })}>
      {half ? <Columns2 size={13} /> : <PanelTop size={13} />}{half ? moteText('半宽') : moteText('通栏')}
    </button>
    {inline ? <button onClick={toggle}><EyeOff size={14} />{moteText('隐藏')}</button>
      : <Switch name={title} checked={item.enabled} toggle={toggle} />}
  </div>;
}

function Preview({ layout }: { layout: Widget[] }) {
  const pairs = pairedWidgets(layout);
  let row = 0, right = false;
  return <svg width="36" height="38" viewBox="0 0 36 38" fill="currentColor" aria-hidden>
    {layout.filter(item => item.enabled).map(({ id }) => {
      const half = pairs.has(id);
      const x = right ? 19 : 0, y = row * 5 + 2;
      if (!half || right) row++;
      right = half && !right;
      return <rect key={id} x={x} y={y} rx="1" width={half ? 17 : 36} height="4" opacity={1 - y / 55} />;
    })}
  </svg>;
}

export function CustomizerDrawer({ prefs, save, close }: Editor & { close: () => void }) {
  const [drag, setDrag] = useState<SpendingWidgetId>();
  const [drop, setDrop] = useState<{ id: SpendingWidgetId; after: boolean }>();
  const names = presetNames(), meta = widgets();
  const hints = { balanced: moteText('推荐布局'), atlas: moteText('热力与节奏'), deep: moteText('流向与结构'), all: moteText('全部 9 块') };
  const reset = () => save({ ...defaultSpendingViewPreferences(), monthlyBudget: prefs.monthlyBudget });
  const finishDrag = () => { setDrag(undefined); setDrop(undefined); };
  return <Panel drawer title={moteText('定制视图 · {0}/9', prefs.layout.filter(w => w.enabled).length)} close={close}
    footer={<>
      <button onClick={reset}><RotateCcw size={14} />{moteText('恢复推荐默认')}</button>
      <button className="sp-primary" onClick={close}>{moteText('完成')}</button>
    </>}>
    <p className="sp-note">{moteText('更改即时生效。相邻半宽并排，单独一块自动铺满。')}</p>
    <div className="sp-between"><h3>{moteText('视图预设')}</h3>
      <span className="sp-tag">{prefs.preset === 'custom' ? moteText('自定义组合') : names[prefs.preset]}</span>
    </div>
    <div className="sp-presets">
      {(Object.keys(names) as Array<keyof typeof names>).map(preset => {
        const layout = spendingPresetLayout(preset);
        return <button key={preset} data-preset={preset} aria-pressed={prefs.preset === preset}
          onClick={() => save({ ...prefs, preset, layout })}>
          <Preview layout={layout} /><span>{names[preset]}<small>{hints[preset]}</small></span>
        </button>;
      })}
    </div>
    <div className="sp-between"><h3>{moteText('积木编排')}</h3>
      <div className="sp-flex"><small>{moteText('页内快捷排序')}</small>
        <Switch name={moteText('页内快捷排序')} checked={!!prefs.inlineEdit} toggle={() => save({ ...prefs, inlineEdit: !prefs.inlineEdit })} />
      </div>
    </div>
    <div className="sp-parts">
      {prefs.layout.map(item => {
        const { id } = item;
        const info = meta[id];
        return <div key={id} data-part={id} data-dragging={drag === id}
          data-drop={drop?.id === id ? drop.after ? 'after' : 'before' : undefined}
          onDragOver={e => {
            if (!drag) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            const box = e.currentTarget.getBoundingClientRect();
            setDrop({ id, after: e.clientY > box.top + box.height / 2 });
          }}
          onDrop={e => {
            e.preventDefault();
            if (drag && drag !== id) save({ ...prefs, preset: 'custom', layout: moveWidget(prefs.layout, drag, id, !!drop?.after) });
            finishDrag();
          }}>
          <span draggable className="sp-grip" title={moteText('拖动排序')} onDragEnd={finishDrag} onDragStart={e => {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', id);
            e.dataTransfer.setDragImage(e.currentTarget.parentElement!, 14, 20);
            setDrag(id);
          }}><GripVertical size={16} /></span>
          <div className="sp-grow"><strong>{info.title}</strong> <span className="sp-tag">{info.tag}</span>
            <small>{info.description}</small></div>
          <WidgetTools {...{ item, prefs, save }} />
        </div>;
      })}
    </div>
    <details><summary>{moteText('查看当前视图配置 JSON')}</summary><pre>{JSON.stringify(prefs, null, 2)}</pre></details>
  </Panel>;
}
