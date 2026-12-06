import type {PluginCatalogEntry} from '@mote/shared';
import {moteText} from './i18n.js';

/** A catalog entry may also name a fixed directory in this repository. Only
 * this server-side declaration can select a local artifact; resolve/install
 * requests still carry just {repository, tag}. */
export type OfficialPluginCatalogEntry=PluginCatalogEntry&{readonly localDirectory?:string;readonly hidden?:boolean};

/** Fixed artifacts for the official plugin catalog.
 * Free-form GitHub install stays under Settings → 运行与诊断. */
export const OFFICIAL_PLUGIN_CATALOG: readonly OfficialPluginCatalogEntry[] = Object.freeze([
  {
    repository: 'mote/official-notion-connector',
    tag: 'v0.1.0',
    localDirectory: 'official-plugins/notion',
    name: moteText('Notion 只读'),
    description: moteText('只读归档已选择的页面或数据库（官方连接器）'),
    group: 'connectors',
    runtime: 'service',
    packageId: 'mote.official.notion',
  },
  {
    repository: 'mote/official-slack-connector',
    tag: 'v0.1.0',
    localDirectory: 'official-plugins/slack',
    name: moteText('Slack 归档'),
    description: moteText('个人 Slack 归档；发送需第二次授权并经行动平台逐条确认'),
    group: 'connectors',
    runtime: 'service',
    packageId: 'mote.official.slack',
  },
  {
    repository: 'mote/official-feishu-session-connector',
    tag: 'v0.1.0',
    localDirectory: 'official-plugins/feishu-session',
    name: moteText('飞书会话'),
    description: moteText('归档所选会话；发送需第二次授权并经行动平台逐条确认'),
    group: 'connectors',
    runtime: 'service',
    packageId: 'mote.official.feishu-session',
  },
  {
    repository: 'mote/official-markdown-export',
    tag: 'v0.1.0',
    localDirectory: 'official-plugins/markdown-export',
    name: moteText('Markdown / Obsidian 导出'),
    description: moteText('按游标把已选来源连续写入本地文件夹或 Obsidian vault（官方出站包）'),
    group: 'outbound-processing',
    runtime: 'service',
    packageId: 'mote.official.markdown-export',
  },
  {
    repository: 'mote/official-qoder-cli',
    tag: 'v0.1.0',
    localDirectory: 'official-plugins/qoder-cli',
    name: moteText('本机 Qoder CLI'),
    description: moteText('通过本机已登录的 qodercli 执行任务与导入，不转发账号凭据（官方推理插件）'),
    group: 'agent-runtimes',
    runtime: 'service',
    packageId: 'mote.official.qoder-cli',
  },
]);

/** Public catalog projection. A repository-relative artifact location stays
 * server-side; clients only receive the pinned synthetic identity. */
export function officialPluginCatalog(): PluginCatalogEntry[] {
  return OFFICIAL_PLUGIN_CATALOG.filter(entry=>!entry.hidden).map(({localDirectory:_localDirectory,hidden:_hidden,...entry})=>({...entry,name:moteText(entry.name),description:moteText(entry.description)}));
}

/** Exact identity match for an in-repository official artifact. A wrong tag is
 * deliberately not matched: callers must reject it instead of falling through
 * to a same-named GitHub repository. */
export function officialLocalPluginEntry(repository:string,tag:string|undefined,extraCatalog:readonly OfficialPluginCatalogEntry[]=[]):(OfficialPluginCatalogEntry&{localDirectory:string})|undefined {
  return [...OFFICIAL_PLUGIN_CATALOG,...extraCatalog].find(value=>value.repository===repository&&value.localDirectory&&value.tag===tag) as (OfficialPluginCatalogEntry&{localDirectory:string})|undefined;
}

export function isOfficialLocalPluginRepository(repository:string,extraCatalog:readonly OfficialPluginCatalogEntry[]=[]):boolean {
  return [...OFFICIAL_PLUGIN_CATALOG,...extraCatalog].some(value=>value.repository===repository&&Boolean(value.localDirectory));
}
