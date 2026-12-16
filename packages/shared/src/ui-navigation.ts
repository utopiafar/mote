export type NavItemId = 'chat'|'feed'|'ideas'|'goals'|'library'|'memory'|'connections'|'settings';
export type NavGroup = 'daily'|'manage';
export type NavItem = {
  id: NavItemId;
  label: string;
  group: NavGroup;
  order: number;
  icon: string;
  packageId: string;
  badge?: 'ideas'|'connections';
};

export const officialNavigation: readonly NavItem[] = [
  {id: 'chat', label: '聊天', group: 'daily', order: 10, icon: 'message-circle', packageId: 'mote.ask'},
  {id: 'feed', label: '动态', group: 'daily', order: 20, icon: 'newspaper', packageId: 'mote.assistant'},
  {id: 'ideas', label: '点子', group: 'daily', order: 30, icon: 'lightbulb', packageId: 'mote.assistant', badge: 'ideas'},
  {id: 'goals', label: '目标', group: 'daily', order: 40, icon: 'square-check', packageId: 'mote.assistant'},
  {id: 'library', label: '资料库', group: 'daily', order: 50, icon: 'layout-grid', packageId: 'mote.library'},
  {id: 'memory', label: '记忆', group: 'manage', order: 10, icon: 'brain', packageId: 'mote.assistant'},
  {id: 'connections', label: '连接', group: 'manage', order: 20, icon: 'plug', packageId: 'mote.connections', badge: 'connections'},
  {id: 'settings', label: '设置', group: 'manage', order: 30, icon: 'sliders-horizontal', packageId: 'mote.system'},
];

/** Icons a plugin page may request for its compact sidebar entry. Unknown
 * names fall back to the generic plugin icon so a page cannot inject markup. */
export const pluginNavIcons = ['puzzle', 'cloud-sun', 'receipt', 'clock', 'footprints', 'book-open', 'chart-pie', 'calendar', 'globe', 'heart', 'sparkles'] as const;
export type PluginNavIcon = typeof pluginNavIcons[number];
export function pluginNavIcon(value: unknown): PluginNavIcon {
  return typeof value === 'string' && (pluginNavIcons as readonly string[]).includes(value) ? value as PluginNavIcon : 'puzzle';
}

/** `label` is the page's full title; `navLabel` is an optional short name for
 * narrow navigation rails (≤3 CJK characters or ≤10 Latin characters). */
export type PinnedNavPage = {pageId: string; label: string; packageId: string; navLabel?: string; icon?: PluginNavIcon};

export function navigationFor({enabledPackages, registered, pinned = []}: {
  enabledPackages: ReadonlySet<string>;
  registered: ReadonlySet<NavItemId>;
  pinned?: readonly PinnedNavPage[];
}): {daily: Array<NavItem|PinnedNavPage>; manage: NavItem[]} {
  const groups: Record<NavGroup, NavItem[]> = {daily: [], manage: []};
  for (const item of officialNavigation) {
    if (enabledPackages.has(item.packageId) && registered.has(item.id)) groups[item.group].push(item);
  }
  const compare = (a: NavItem, b: NavItem) => a.order - b.order || a.id.localeCompare(b.id, 'en');

  const seen = new Set<string>();
  const pinnedDaily = pinned.filter(page => {
    if (!enabledPackages.has(page.packageId) || seen.has(page.pageId)) return false;
    seen.add(page.pageId);
    return true;
  });
  return {daily: [...groups.daily.sort(compare), ...pinnedDaily], manage: groups.manage.sort(compare)};
}
