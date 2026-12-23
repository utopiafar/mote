import type {DatabaseSync} from 'node:sqlite';
import type {FeedItem,FeedTrack} from '@mote/shared';
import {MOBILE_STRUCTURED_CONFIDENCE_THRESHOLD} from './mobile-layout-parsers/outputs.js';
import {MATERIAL_ANCHOR_OWNER,MATERIAL_ANCHOR_ROLE,captureItemSql} from './unified-storage.js';

type Card=Pick<FeedItem,'title'|'body'|'action'|'gist'|'evidence'>;
type Capture={proof:string;source:string;app:string|null;text:string|null;fact:string|null};
export type FeedDisposition={track:FeedTrack|'noise';sourceApp?:string};

// No app identities or dwell thresholds. An accessibility snapshot can have
// zero duration and still contain a complete conversation or article.
const navigation=/^(?:工作台|入口页?|桌面|主屏幕?|启动器|设置页?|通知栏|首页|消息|待办|应用|通讯录|我的|发现|推荐|关注|搜索|返回|更多|未读|全部|热门|加载中|展开|高赞|评论区?|条评论|暂无评论|还没有评论|没有评论|说点什么|留下你的评论|写下评论|写评论|点赞|回复|分享|launcher|home(?: screen)?|settings|workbench|dashboard|messages?|unread|search|back|loading|top comments?|comments?|no comments(?: yet)?|add a comment|write a comment|reply|share|秒|毫秒|ms|seconds?|s|[\d\s\p{P}\p{S}])+$/iu;
const idle=/(?:仅|只|短暂|短时)?(?:停留在?|停在|打开|进入|切换到|切回).{0,12}(?:工作台|入口页|启动页|桌面|主屏幕|设置页)|(?:前台(?:时长|停留|切换|运行|持续)|仅有前台|前台.{0,6}\d+\s*(?:秒|ms)|短暂切换|应用切换|未读数变化)|(?:idle|stayed|paused|landed|switched).{0,22}(?:workbench|launcher|dashboard|home screen|settings|entry (?:screen|page))|foreground (?:time|duration|only)|brief app switch|(?:switched to|opened).{0,20} for \d+ (?:ms|seconds?)/iu;
const emptyComments=/(?:评论|留言).{0,16}(?:空壳|为空|只有入口|无正文|缺少正文|没有正文|未加载)|(?:没有|未见|缺少|未显示|看不到|无).{0,8}(?:评论|留言)(?:内容|正文)|(?:empty|unloaded) comment|(?:no|missing|without) comment (?:text|body|content)/iu;
const commentShell=/(?:评论区?|留言).{0,32}(?:补齐|缺|找回|找不到|不含|没|未|无|看不到).{0,8}正文|(?:补齐|找回|缺少).{0,8}评论正文/iu;
const inboxStatus=/消息列表|工作台|通知中心|message list|workbench|notification cent(?:er|re)/iu;
const noAction=/(?:未见|没有|未确认|无法确认|未看到|并未|未发生|未发出|没有证据).{0,12}(?:操作|办理|发送|发出|回复|互动|决定|提交)|no (?:visible )?(?:action|interaction|reply)|did not (?:reply|send|submit)/iu;
const passive=/刷到|浏览|围观|刷帖|网友|博主|发帖人|楼主|评论区|帖子|他人|看了|比价|调研|brows(?:ed|ing)|scrolled|read (?:a |the )?(?:post|article|comments?)|third.party|research(?:ed|ing)?/iu;
const thirdParty=/博主|楼主|网友|发帖人|第三方|评论区|帖子|\b(?:comments?|post|article|blogger|third.party)\b/iu;
const ownerAction=/(?:你|本人|用户|我)(?:已(?:经)?|刚刚|主动|亲自)?(?:回复|发出|发送|提交|下单|付款|支付|预约|预订|完成|签署|同意|批准|确认|约好)|(?:you|owner|user|I) (?:have |has )?(?:sent|replied|submitted|paid|booked|completed|signed|approved|confirmed|agreed)\b/iu;
const conversation=/私信|私聊|聊天|对话|双方|双向|群聊|群里|[与和].{1,12}(?:沟通|约定|敲定|确认)|direct messages?|\bchat\b|conversation|both parties/iu;
const outcome=/达成|敲定|商定|约定|约好|定下|同意|确认|决定|谈妥|口径|共识|agreed|confirmed|scheduled|decided|settled/iu;

export function mobileStatusOnly(headline:string,body:string){
 if(emptyComments.test(headline+'\n'+body)||commentShell.test(headline))return true;
 if(ownerAction.test(headline))return false;
 if(idle.test(headline)||idle.test(body)&&noAction.test(body)&&!passive.test(headline))return true;
 return inboxStatus.test(headline)&&/(?:未读|切换|只说明|仅显示|停在|unread|switching|only shows)/iu.test(body)&&
  !ownerAction.test(body)&&!(conversation.test(body)&&outcome.test(body));
}

function hasContent(text:string,app:string|null){
 const value=(app?text.replaceAll(app,''):text).trim();
 return Boolean(value&&!navigation.test(value));
}

/** Only cited captures can set the track. A Material anchor points at its
 * precise block members. Other app samples, recall and previous card versions
 * can share the disclosure set without being evidence of this event. */
export function mobileFeedDisposition(db:DatabaseSync,card:Card,visibleIds:readonly string[]):FeedDisposition{
 if(!card.evidence.length)return {track:'main'};
 const quoted=card.evidence.map(proof=>proof.id);
 const rows=db.prepare(`WITH proofs AS (SELECT DISTINCT value AS id FROM json_each(?)),
  roots AS (SELECT id AS proof,id FROM proofs UNION ALL
   SELECT p.id,l.target_id FROM proofs p CROSS JOIN evidence_links l
    ON l.owner_type='${MATERIAL_ANCHOR_OWNER}' AND l.owner_id=p.id AND l.target_type='item' AND l.role='${MATERIAL_ANCHOR_ROLE}')
  SELECT r.proof,i.source_kind AS source,
    coalesce(nullif(json_extract(i.payload_json,'$.appName'),''),json_extract(i.payload_json,'$.metadata.media.sessions[0].appName')) AS app,
    substr(coalesce(nullif(json_extract(i.payload_json,'$.ocrText'),''),
     json_extract(i.payload_json,'$.metadata.notification.bigText'),json_extract(i.payload_json,'$.metadata.notification.text'),
     json_extract(i.payload_json,'$.metadata.notification.textLines[0]'),json_extract(i.payload_json,'$.metadata.media.sessions[0].title'),
     o.content_text),1,2048) AS text,
    json_extract(o.metadata_json,'$.fact.kind') AS fact
  FROM roots r CROSS JOIN items i ON i.id=r.id
  LEFT JOIN item_outputs o ON o.item_id=i.id AND o.kind='structured_fact' AND o.current=1
   AND json_extract(o.metadata_json,'$.confidence')>=?
  WHERE i.platform IN ('android','ios') AND i.source_kind IN ('activity','device_event','ui_page','screen','notification','media','message')
   AND ${captureItemSql('i')} AND i.id IN (SELECT value FROM json_each(?))`)
  .iterate(JSON.stringify(quoted),MOBILE_STRUCTURED_CONFIDENCE_THRESHOLD,JSON.stringify(visibleIds)) as Iterable<Capture>;
 // Strongest citation comes first. An independently cited note, recording
 // or Coding session is still a main event even if a screen is also linked.
 let mobileFirst=false,primary:Capture|undefined;
 const content=new Set<string>();
 for(const row of rows){
  if(row.proof===quoted[0])mobileFirst=true;
  if(row.source==='activity'||row.source==='device_event')continue;
  const text=row.text??(row.source==='screen'?card.evidence.find(proof=>proof.id===row.proof)?.quote??'':'');
  if(!hasContent(text,row.app))continue;
  content.add(row.proof);
  if(!primary||primary.proof!==quoted[0]&&row.proof===quoted[0])primary=row;
 }
 if(!mobileFirst)return {track:'main'};
 const headline=[card.title,card.gist,card.action].join(' ');
 if(!primary||mobileStatusOnly(headline,card.body))return {track:'noise'};
 const excerpts=card.evidence.filter(proof=>content.has(proof.id)).map(proof=>proof.quote).join('\n');
 if(navigation.test(excerpts.trim()))return {track:'noise'};
 const summary=headline+'\n'+card.body;
 // Preserve the parser's content/transaction distinction even when a quoted
 // author uses first-person language. An ordinary chat still needs an outcome.
 const fact=primary.fact;
 if(fact==='payment_receipt'||fact==='order_record')return {track:'main'};
 const reading=fact==='content_view'||fact==='content_feed'||fact==='product_listing'||fact==='media_view'||
  passive.test(headline)||thirdParty.test(excerpts)||thirdParty.test(summary);
 if(!reading&&!noAction.test(summary)&&
    (ownerAction.test(summary)||(fact==='chat_session'||conversation.test(summary))&&outcome.test(summary)))return {track:'main'};
 const app=primary.app;
 const sourceApp=app?.trim().slice(0,80);
 return {track:'browsing',...(sourceApp&&!/[\u0000-\u001f\u007f]/.test(sourceApp)?{sourceApp}:{})};
}
