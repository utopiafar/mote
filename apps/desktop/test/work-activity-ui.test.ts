import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {JSDOM} from 'jsdom';
import {readFileSync} from 'node:fs';
import '@mote/shared/i18n-desktop';
import {configureLocale} from '@mote/shared/i18n';
import type {WorkActivity,WorkActivityPage} from '@mote/shared';
import type {DesktopApi,Status} from '../src/contracts';
import {createWorkActivityUi} from '../src/work-activity-ui';
import {createWorkPendingUi} from '../src/work-pending-ui';
let dom:JSDOM,ui:ReturnType<typeof createWorkActivityUi>,api:DesktopApi;
const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
const work={id:'fixture.work',goal:'Generated work <script>never runs</script>',state:'running',updatedAt:'2026-10-15T00:00:00Z',progress:{mode:'determinate',total:4,completed:2,failed:1,needsInput:1,excluded:0,unit:'records'},artifacts:[{id:'fixture.result',title:'Generated saved result'}]} as WorkActivity;
const status={authorizationGeneration:1,queueDepth:2,sync:{pendingRecords:3,state:'waiting',message:'Generated local sync'},config:{tokenConfigured:true,serverUrl:'http://127.0.0.1:9999'}} as Status;
beforeEach(()=>{
  dom=new JSDOM(readFileSync(new URL('../src/index.html',import.meta.url),'utf8'));
  vi.stubGlobal('document',dom.window.document);vi.stubGlobal('AbortController',dom.window.AbortController);
  api={workActivity:vi.fn(async()=>({items:[work],nextCursor:10})),openWorkActivity:vi.fn(async()=>{})} as unknown as DesktopApi;
  ui=createWorkActivityUi(api,vi.fn());ui.update(status);
});
afterEach(()=>{ui.dispose();vi.useRealTimers();dom.window.close();vi.unstubAllGlobals();configureLocale(()=>'zh-CN');});
it('shows actual central work alongside local delivery and opens only the central activity destination',async()=>{
  ui.show();await flush();const list=document.getElementById('work-list')!;
  expect(list.textContent).toContain(work.goal);expect(list.querySelector('script')).toBeNull();
  expect(list.textContent).toContain('2 / 4');expect(list.textContent).toContain('Generated saved result');
  expect(document.getElementById('work-local-state')!.textContent).toBe('Generated local sync');expect(document.getElementById('work-local-pending')!.textContent).toContain('3');
  list.querySelector<HTMLButtonElement>('button')!.click();expect(api.openWorkActivity).toHaveBeenCalledWith(work.id);
  document.getElementById('work-next')!.click();await flush();expect(api.workActivity).toHaveBeenLastCalledWith({state:'active',cursor:10});
  document.querySelector<HTMLButtonElement>('[data-work-state=attention]')!.click();await flush();expect(api.workActivity).toHaveBeenLastCalledWith({state:'attention'});
});
it('revokes old work on identity change and ignores late responses after leaving or disposal',async()=>{
  let finish!:(page:WorkActivityPage)=>void;
  vi.mocked(api.workActivity).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));ui.show();
  ui.update({...status,authorizationGeneration:2,config:{...status.config,tokenConfigured:false}});
  expect(document.getElementById('work-list')!.textContent).toBe('');finish({items:[work],nextCursor:null});await flush();
  expect(document.getElementById('work-list')!.textContent).toBe('');
  ui.update(status);await flush();expect(document.getElementById('work-list')!.textContent).toContain(work.goal);
  vi.mocked(api.workActivity).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));document.getElementById('work-refresh')!.click();ui.hide();finish({items:[{...work,goal:'Generated late result'}],nextCursor:null});await flush();expect(document.getElementById('work-list')!.textContent).not.toContain('Generated late result');
  ui.show();await flush();ui.dispose();expect(document.getElementById('work-list')!.textContent).toBe('');
  const count=vi.mocked(api.workActivity).mock.calls.length;document.getElementById('work-refresh')!.click();await flush();expect(api.workActivity).toHaveBeenCalledTimes(count);
});

const offline="Error invoking remote method 'mote:work-activity': TypeError: fetch failed";
const offlineMessage='暂时无法连接中央。连接恢复后会自动刷新工作进度。';
function expectFailure(guidance:string,diagnostic:string,summary='技术详情'){
  const message=document.getElementById('work-status')!;
  expect(message.hidden).toBe(false);
  expect(message.firstChild?.textContent).toBe(guidance);
  expect(message.childNodes).toHaveLength(2);
  const details=message.querySelector<HTMLDetailsElement>('details.ui-diagnostic')!;
  expect(details.open).toBe(false);
  expect(details.querySelector('summary')?.textContent).toBe(summary);
  expect(details.querySelector('pre')?.textContent).toBe(diagnostic);
}

it('keeps local notes usable when Central goes offline under More, then recovers on polling and manual refresh',async()=>{
  vi.useFakeTimers({toFake:['setInterval','clearInterval']});
  document.querySelector<HTMLElement>('[data-page="work"]')!.hidden=false;
  const item={key:'note:queued',source:'note' as const,title:'Generated queued note',observedAt:work.updatedAt,preview:'Generated note'};
  api.localContent=vi.fn(async()=>({items:[item],total:1}));
  const open=vi.fn(),pending=createWorkPendingUi(api,open,vi.fn());
  const local={...status,queueDepth:1,sync:{...status.sync,pendingRecords:1}};
  pending.update(local);ui.update(local);
  const draft=document.getElementById('note-text') as HTMLTextAreaElement;
  draft.value='Generated unsaved draft';
  const more=document.getElementById('home-sync-details') as HTMLDetailsElement;
  const refresh=document.getElementById('work-refresh') as HTMLButtonElement;
  const retry=document.getElementById('retry') as HTMLButtonElement;
  const list=document.getElementById('work-list')!,message=document.getElementById('work-status')!;
  ui.show();pending.show();await flush();
  expect(list.textContent).toContain(work.goal);
  const row=document.querySelector<HTMLButtonElement>('#work-pending-list button')!;
  vi.mocked(api.workActivity).mockRejectedValueOnce(Error(offline)).mockRejectedValueOnce(Error(offline))
    .mockResolvedValueOnce({items:[],nextCursor:null});
  vi.advanceTimersByTime(5000);await flush();
  expect(more.open).toBe(false);
  expect(more.contains(message)).toBe(true);
  expect(more.contains(retry)).toBe(false);
  expect(retry.hidden).toBe(false);
  expect(retry.disabled).toBe(false);
  expect(more.contains(row)).toBe(false);
  row.click();expect(open).toHaveBeenCalledWith(item);
  more.open=true;
  expectFailure(offlineMessage,offline);
  expect(list.childElementCount).toBe(0);
  expect(list.getAttribute('aria-busy')).toBe('false');
  expect(refresh.disabled).toBe(false);
  expect(document.getElementById('work-local-pending')!.textContent).toBe('待同步 1 条');
  expect(document.getElementById('work-local-state')!.textContent).toBe(status.sync.message);

  ui.hide();pending.hide();
  ui.show();pending.show();await flush();
  expectFailure(offlineMessage,offline);
  vi.advanceTimersByTime(5000);await flush();
  expect(message.textContent).toBe('目前没有正在进行的工作');
  expect(message.querySelector('details')).toBeNull();
  refresh.click();await flush();
  expect(api.workActivity).toHaveBeenCalledTimes(5);
  expect(list.textContent).toContain(work.goal);
  expect(message.textContent).toBe('');
  expect(document.querySelector('#work-pending-list button')).toBe(row);
  expect(draft.value).toBe('Generated unsaved draft');
  pending.hide();ui.dispose();
  vi.advanceTimersByTime(5000);await flush();
  expect(api.workActivity).toHaveBeenCalledTimes(5);
});

it.each([
  Error(offline),
  new TypeError('fetch failed'),
  Error("Error invoking remote method 'mote:work-activity': TimeoutError: The operation was aborted due to timeout"),
])('localizes an initial offline read and clears the diagnostic on manual retry for %s',async error=>{
  configureLocale(()=>'en');
  vi.mocked(api.workActivity).mockRejectedValueOnce(error);
  ui.show();await flush();
  expectFailure('Can’t reach Central right now. Work progress will refresh automatically when the connection returns.',error.message,'Technical details');
  document.getElementById('work-refresh')!.click();await flush();
  expect(document.getElementById('work-status')!.textContent).toBe('');
  expect(document.getElementById('work-list')!.textContent).toContain(work.goal);
});

it.each([
  ['令牌失效。重新登录。','令牌失效。重新登录。'],
  ['先登录中央，各页面会共用这次登录','先登录中央，各页面会共用这次登录'],
  ['Invalid work activity response','读取活动失败，重试。'],
  ['Invalid work activity response: fetch failed','读取活动失败，重试。'],
  ['IPC denied: wrong-window','读取活动失败，重试。'],
])('distinguishes %s from a disconnected work read',async(reason,guidance)=>{
  const diagnostic=`Error invoking remote method 'mote:work-activity': Error: ${reason}`;
  vi.mocked(api.workActivity).mockRejectedValueOnce(Error(diagnostic));
  ui.update({...status,centralOffline:true});
  ui.show();await flush();
  expectFailure(guidance,diagnostic);
});

it('keeps work visible on an open failure and ignores a late rejection after sign-out',async()=>{
  ui.show();await flush();
  const button=document.querySelector<HTMLButtonElement>('#work-list button')!;
  const diagnostic="Error invoking remote method 'mote:central-work': Error: IPC denied: wrong-window";
  vi.mocked(api.openWorkActivity).mockRejectedValueOnce(Error(diagnostic));
  button.click();await flush();
  expectFailure('无法打开中央工作台，请重试。',diagnostic);
  expect(document.getElementById('work-list')!.textContent).toContain(work.goal);
  let reject!:(error:Error)=>void;
  vi.mocked(api.openWorkActivity).mockImplementationOnce(()=>new Promise<void>((_,fail)=>{reject=fail;}));
  button.click();
  ui.update({...status,config:{...status.config,authSignedOut:true}});
  reject(Error(diagnostic));await flush();
  expect(document.getElementById('work-status')!.textContent).toBe('连接中央后查看资料整理、问答与记忆工作的进展。');
  expect(api.workActivity).toHaveBeenCalledOnce();
});
