import type {DatabaseSync} from 'node:sqlite';
import type {RawUiTreeNode} from '@mote/shared';
import {larkChatRows} from './mobile-layout-parsers/lark-chat-rows.js';
import {larkWebState,larkWebView} from './mobile-layout-parsers/lark-web.js';
import {idlefishEmptyPriceRegion,isMarketUpdateSurface,isXhsFeedShell} from './mobile-layout-parsers/surfaces.js';

export type ScreenshotOcrPriority='blindspot'|'normal'|'cold_store';

export interface ScreenshotOcrPolicyDecision{
  shouldRunOcr:boolean;
  priority:ScreenshotOcrPriority;
  reason:string;
}

export interface ScreenshotOcrPolicyInput{
  platform?:string;
  appId?:string;
  appName?:string;
  windowTitle?:string;
  activityName?:string;
  rawUiTree?:RawUiTreeNode;
  screenWidth?:number;
  screenHeight?:number;
  /** OCR text the device already produced for this screenshot. */
  clientOcrText?:string;
  /** Densest accessibility page text captured on the same device and app near this screenshot. */
  companion?:{textLength:number;deltaMs:number}|null;
}

export const COMPANION_WINDOW_MS=10_000;
export const COMPANION_MIN_TEXT_LENGTH=80;
export const CLIENT_OCR_MIN_TEXT_LENGTH=24;

const SYSTEM_APP_PATTERNS:readonly RegExp[]=[
  /^com\.android\.(?:launcher\d*|systemui|settings|keyguard|permissioncontroller(?:\..*)?|inputmethod\..*|credentialmanager(?:\..*)?)$/,
  /^com\.google\.android\.(?:inputmethod\..*|gms\.auth(?:\..*)?)$/,
  /^com\.miui\.(?:home|keyguard|aod|securitycenter|permcenter)$/,
  /^com\.huawei\.(?:android\.launcher|systemmanager)$/,
  /^com\.hihonor\.(?:android\.launcher|systemmanager)$/,
  /^com\.oppo\.launcher$/,
  /^com\.coloros\.launcher$/,
  /^com\.vivo\.launcher$/,
  /^com\.bbk\.launcher2$/,
  /^com\.sec\.android\.app\.launcher$/,
  /^com\.apple\.(?:springboard|Preferences|dock|WindowManager|loginwindow|controlcenter|ControlCenter|systempreferences|SystemSettings|Spotlight|inputmethod\..*)$/,
];

const SYSTEM_ACTIVITY_PATTERN=/(?:^|\.)(?:\w*Launcher\w*|\w*Keyguard\w*|SystemUI|\w*InputMethod\w*)(?:Activity)?(?:$|\$)|(?:^|\.)PermissionController|GrantPermissions|\.SettingsActivity$/;
const SYSTEM_APP_NAME_PATTERN=/^(?:锁屏|Lock Screen|系统界面|System UI|桌面|启动器|Launcher|系统设置|System Settings|输入法|Input Method)$/;

const SENSITIVE_APP_PATTERNS:readonly RegExp[]=[
  /^com\.agilebits\.onepassword$/,
  /^com\.onepassword\.android$/,
  /^com\.x8bit\.bitwarden$/,
  /^keepass2android\.keepass2android$/,
];

const SENSITIVE_TEXT_PATTERN=/(?:支付密码|交易密码|登录密码|银行卡密码|输入密码|密码输入|验证码|校验码|动态码|动态密码|安全码|CVV|CVC|verification code|one[- ]time (?:code|password)|\bOTP\b)/i;
const FLUTTER_ACTIVITY_PATTERN=/flutter|flutterboost|fishflutterboost/i;
const MOBILE_PLATFORMS:readonly string[]=['android','ios'];

function textOf(input:ScreenshotOcrPolicyInput,field:'appId'|'appName'|'windowTitle'|'activityName'|'clientOcrText'):string{
  return (input[field]??'').trim();
}

export function isSystemScreenshotSurface(input:ScreenshotOcrPolicyInput):boolean{
  const appId=textOf(input,'appId');
  return isMarketUpdateSurface(appId,input.activityName,input.rawUiTree)||SYSTEM_APP_PATTERNS.some(pattern=>pattern.test(appId))||
    SYSTEM_APP_NAME_PATTERN.test(textOf(input,'appName'))||SYSTEM_ACTIVITY_PATTERN.test(textOf(input,'activityName'));
}

/** Pure deterministic routing decision for automatic screenshot OCR. */
export function evaluateScreenshotOcrPolicy(input:ScreenshotOcrPolicyInput):ScreenshotOcrPolicyDecision{
  const decision=(shouldRunOcr:boolean,priority:ScreenshotOcrPriority,reason:string):ScreenshotOcrPolicyDecision=>({shouldRunOcr,priority,reason});
  const appId=textOf(input,'appId'),appName=textOf(input,'appName'),activityName=textOf(input,'activityName');
  if(isSystemScreenshotSurface(input))return decision(false,'cold_store','system_surface');
  if(SENSITIVE_APP_PATTERNS.some(pattern=>pattern.test(appId))||SENSITIVE_TEXT_PATTERN.test([appName,textOf(input,'windowTitle'),textOf(input,'clientOcrText')].join('\n')))return decision(false,'cold_store','sensitive_surface');
  if(textOf(input,'clientOcrText').length>=CLIENT_OCR_MIN_TEXT_LENGTH)return decision(false,'cold_store','client_ocr_sufficient');
  // A dense page in the same app can be the inbox or the previous article.
  // Prefer direct evidence of an unreadable region on this screenshot.
  const {rawUiTree,screenWidth,screenHeight}=input;
  if(input.platform==='android'&&rawUiTree&&screenWidth&&screenHeight){
    const layout={packageName:appId,activityName,rawUiTree,screenWidth,screenHeight};
    if(appId==='com.ss.android.lark'){
      const web=larkWebView(layout);
      if(web){
        const state=larkWebState(layout,web);
        if(state==='loading')return decision(false,'cold_store','webview_loading');
        if(state==='empty')return decision(true,'blindspot','webview_body_missing');
      }else if(larkChatRows(layout)?.needsOcr)return decision(true,'blindspot','chat_body_missing');
    }
    if(isXhsFeedShell(layout))return decision(true,'blindspot','feed_body_missing');
    if(idlefishEmptyPriceRegion(layout))return decision(true,'blindspot','listing_price_missing');
  }
  const companion=input.companion;
  if(companion&&Math.abs(companion.deltaMs)<=COMPANION_WINDOW_MS){
    if(companion.textLength>=COMPANION_MIN_TEXT_LENGTH)return decision(false,'cold_store','accessibility_text_coverage');
    if(MOBILE_PLATFORMS.includes(input.platform??''))return decision(true,'blindspot','thin_accessibility_text');
  }
  if(MOBILE_PLATFORMS.includes(input.platform??''))return decision(true,'blindspot',FLUTTER_ACTIVITY_PATTERN.test(activityName)?'flutter_or_canvas_surface':'no_text_coverage');
  return decision(true,'normal','desktop_screen_no_coverage');
}

export interface ScreenshotTextCompanion{readonly companionId:string;readonly textLength:number;readonly deltaMs:number}

/** Read the densest accessibility page text captured on the same device and app
 * within the companion window around a screenshot. Read-only; never writes. */
export function findScreenshotTextCompanion(db:DatabaseSync,input:{deviceId:string;appId:string;capturedAt:string;excludeId?:string;windowMs?:number}):ScreenshotTextCompanion|null{
  const capturedMs=Date.parse(input.capturedAt);
  if(!Number.isFinite(capturedMs))return null;
  const windowMs=input.windowMs??COMPANION_WINDOW_MS;
  const rows=db.prepare(`SELECT id, occurred_at AS capturedAt, length(COALESCE(json_extract(payload_json,'$.ocrText'),'')) AS textLength
    FROM items
    WHERE device_id=? AND fingerprint IS NOT NULL AND deleted_at IS NULL
      AND json_extract(payload_json,'$.source')='ui_page'
      AND (?='' OR json_extract(payload_json,'$.appId')=?)
      AND (?='' OR id<>?)
      AND occurred_at>=? AND occurred_at<=?
    ORDER BY textLength DESC, occurred_at ASC LIMIT 16`)
    .all(input.deviceId,input.appId,input.appId,input.excludeId??'',input.excludeId??'',new Date(capturedMs-windowMs).toISOString(),new Date(capturedMs+windowMs).toISOString()) as {id:string;capturedAt:string;textLength:number}[];
  let best:ScreenshotTextCompanion|null=null;
  for(const row of rows){
    const at=Date.parse(row.capturedAt);
    if(!Number.isFinite(at))continue;
    const deltaMs=at-capturedMs;
    if(best&&row.textLength<=best.textLength)continue;
    best={companionId:row.id,textLength:row.textLength,deltaMs};
  }
  return best;
}
