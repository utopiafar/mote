import { connectionToken, requireConnectionToken } from './login-session';
import { meteredBody } from './upload-meter';
import { moteText, getLocale } from '@mote/shared/i18n';
import type { CaptureEvent, Config } from './contracts';
import { validateServerUrl } from './config';
import { TransportFailure, failureCode, safeErrorName, httpFailure, type EventJournal } from './support';
import { readResponseText } from './response-body';
import {INGRESS_VERSION_HEADERS,requireIngressReceipt} from './ingress-protocol';

// Authentication is the explicit Bearer header. Omit ambient HTTP credentials so
// fetch does not attempt to replay a streaming upload after a 401 response.
export class DeletedCaptureFailure extends TransportFailure {}


export async function uploadCapture(config: Config, event: CaptureEvent, image?: Buffer, signal?: AbortSignal, onBytes?: (bytes: number) => void): Promise<void> {
  const origin = validateServerUrl(config.serverUrl);
  if (!connectionToken(config)) throw new TransportFailure(moteText("配置中央访问令牌"), 'CONFIG_INVALID');
  let response: Response;
  try {
    response = await fetch(`${origin}/api/captures`, {
      method: 'POST', headers: { ...INGRESS_VERSION_HEADERS,'Accept-Language': getLocale(), 'Authorization': `Bearer ${requireConnectionToken(config)}`, 'Content-Type': 'application/json' },
      credentials: 'omit', redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
      body: meteredBody(JSON.stringify({ ...event, ...(image ? { imageBase64: image.toString('base64') } : {}) }), onBytes),
      ...({ duplex: 'half' } as object),
    });
  } catch (error) { const code = failureCode(error, 'UPLOAD'); throw new TransportFailure(moteText("无法连接中央，已保留本地队列并等待重试"), code === 'RESPONSE' ? 'NETWORK' : code); }
  if (response.status !== 200 && response.status !== 201) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403) throw new TransportFailure(moteText("中央拒绝访问；检查令牌。队列已保留"), 'AUTH', response.status);
    if (response.status === 409) throw new TransportFailure(moteText("中央报告事件 ID 冲突；队列已保留。检查服务端"), 'CONFLICT', response.status);
    throw new TransportFailure(moteText("中央返回 HTTP {0}；队列已保留", response.status), httpFailure(response.status), response.status);
  }
  try { requireIngressReceipt(JSON.parse(await readResponseText(response, 16384)),{kind:'capture',id:event.id}); }
  catch { throw new TransportFailure(moteText("中央确认格式无效；队列已保留"), 'RESPONSE', response.status); }
}

export async function heartbeat(config: Config, body: object, events?: EventJournal, signal?: AbortSignal): Promise<boolean> {
  if (!connectionToken(config)) return false;
  try {
    const response = await fetch(`${validateServerUrl(config.serverUrl)}/api/devices/heartbeat`, {
      method: 'POST', headers: { 'Accept-Language': getLocale(), 'Authorization': `Bearer ${requireConnectionToken(config)}`, 'Content-Type': 'application/json' },
      credentials: 'omit', redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000), body: JSON.stringify(body),
    });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) void events?.record('HEARTBEAT', httpFailure(response.status), { httpStatus: response.status });
    return response.ok;
  } catch (error) { const code = failureCode(error, 'HEARTBEAT'); void events?.record('HEARTBEAT', code === 'RESPONSE' ? 'NETWORK' : code, {errorName:safeErrorName(error)}); return false; }
}

export async function uploadCaptureBatch(config: Config, entries: { event: CaptureEvent; image?: Buffer }[], signal?: AbortSignal, onBytes?: (bytes: number) => void, onReceipt?: (id: string, status: number) => void): Promise<Map<string, number>> {
  if (!connectionToken(config)) throw new TransportFailure(moteText("配置中央访问令牌"), 'CONFIG_INVALID');
  const origin = validateServerUrl(config.serverUrl);
  let response: Response;
  try { response = await fetch(`${origin}/api/captures/batch`, {
    method: 'POST', credentials: 'omit', redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000),
    headers: { ...INGRESS_VERSION_HEADERS,Authorization: `Bearer ${requireConnectionToken(config)}`, 'Content-Type': 'application/json', 'Accept-Language': getLocale() },
    body: meteredBody(JSON.stringify({ captures: entries.map(({event, image}) => ({ ...event, ...(image ? { imageBase64: image.toString('base64') } : {}) })) }), onBytes),
    ...({ duplex: 'half' } as object),
  }); } catch (error) {
    const code = failureCode(error, 'UPLOAD');
    throw new TransportFailure(moteText("无法连接中央，已保留本地队列并等待重试"), code === 'RESPONSE' ? 'NETWORK' : code);
  }
  if (response.status===413&&entries.length>1) {
    await response.body?.cancel();
    const middle=Math.ceil(entries.length/2),receipts=await uploadCaptureBatch(config,entries.slice(0,middle),signal,onBytes,onReceipt);
    for(const [id,status] of await uploadCaptureBatch(config,entries.slice(middle),signal,onBytes,onReceipt))receipts.set(id,status);
    return receipts;
  }
  if (response.status !== 200) { await response.body?.cancel(); throw new TransportFailure(moteText("批量上传未确认（HTTP {0}）", response.status), httpFailure(response.status), response.status); }
  let body: { results?: {id: string; status: number;receipt?:unknown}[] } | null;
  try { body = JSON.parse(await readResponseText(response, 65536)); }
  catch { throw new TransportFailure(moteText("中央确认格式无效；队列已保留"), 'RESPONSE', response.status); }
  const expected = new Set(entries.map(entry => entry.event.id)), result = new Map<string, number>();
  if (!body || !Array.isArray(body.results) || body.results.length > entries.length) throw new TransportFailure('Invalid batch receipts', 'RESPONSE');
  for (const receipt of body.results) {
    if (!receipt || !expected.has(receipt.id) || result.has(receipt.id) || !Number.isInteger(receipt.status) || !([200, 201].includes(receipt.status) || receipt.status >= 400 && receipt.status <= 599)) throw new TransportFailure('Invalid batch receipts', 'RESPONSE');
    if([200,201].includes(receipt.status))try{requireIngressReceipt(receipt,{kind:'capture',id:receipt.id});}catch{throw new TransportFailure('Invalid batch receipts', 'RESPONSE');}
    else if(receipt.receipt!==undefined)throw new TransportFailure('Invalid batch receipts', 'RESPONSE');
    result.set(receipt.id, receipt.status);
  }
  for (const [id, status] of result) onReceipt?.(id, status);
  return result;
}
