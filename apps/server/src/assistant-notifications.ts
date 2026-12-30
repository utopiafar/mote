import {assistantDecision} from './assistant-decision.js';
import {Temporal} from '@js-temporal/polyfill';
import type {QueryScope} from '@mote/shared';
import type {AssistantCards} from './assistant-cards.js';
import {MAX_NOTIFICATION_INTERVAL_MINUTES,notificationSettingsSchema,type NotificationSettings} from './notification-configuration.js';
import {resolveRoutineWallClock} from './routines-time.js';

type Card=Awaited<ReturnType<AssistantCards['notificationCandidates']>>[number];
const MAX_AGE_MS=24*60*60*1000;

/** Use the same gap/overlap resolution as routine occurrences. A quiet window
 * belongs to its start date; checking yesterday handles a window at midnight. */
function quietWindow(at:number,settings:NotificationSettings){
 const hours=settings.quietHours;if(!hours)return undefined;
 const local=Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(settings.timeZone).toPlainDate();
 const startTime=Temporal.PlainTime.from(hours.start),endTime=Temporal.PlainTime.from(hours.end);
 for(const date of [local.subtract({days:1}),local]){
  const endDate=hours.start<hours.end?date:date.add({days:1});
  const start=resolveRoutineWallClock(settings.timeZone,date,startTime).epochMilliseconds;
  const end=resolveRoutineWallClock(settings.timeZone,endDate,endTime).epochMilliseconds;
  if(at>=start&&at<end)return {start,end};
 }
 return undefined;
}

export type NotificationWindow={at:number;expires:number};
export function notificationWindow(proposedAt:number,settings:NotificationSettings,expiresAt?:string):NotificationWindow{
 const at=quietWindow(proposedAt,settings)?.end??proposedAt;
 const expires=Math.min(at+Math.min(settings.minIntervalMinutes*60_000,MAX_AGE_MS),expiresAt?Date.parse(expiresAt):Infinity);
 return {at,expires};
}

// Older clients reject equal or earlier slots. Keep the earliest possible
// start for that check and the furthest expiry for delayed displays.
export function extendWindow(prior:NotificationWindow|undefined,next:NotificationWindow){
 if(!prior)return next;
 if(prior.at<=next.at&&prior.expires>=next.expires)return prior;
 return {at:Math.min(prior.at,next.at),expires:Math.max(prior.expires,next.expires)};
}

/** Times are an overestimate only. Keep both the live window and its possible
 * predecessor, then follow the chain of closer proposals back to a full gap.
 * Cutting at a fixed age would change the phase of a dense series of alerts. */
export async function notificationCardIds(load:(from:number,before:number)=>Promise<{id:string;at:number;legacy?:boolean}[]>,
 settings:NotificationSettings,now:number,legacy?:Map<string,NotificationWindow>,historyOnly=false){
 const interval=settings.minIntervalMinutes*60_000;
 const since=now-interval-Math.min(interval,MAX_AGE_MS);
 const span=now+1-since+interval;
 const ids=new Set<string>();
 let newer=Infinity,before=now+1;
 // Only extend a dense chain one bounded range at a time. Never split
 // proposals coalesced at the end of the same quiet window.
 for(;;){
  const boundary=before-span;
  const from=quietWindow(boundary-1,settings)?.start??boundary;
  const proposals=await load(from,before);
  for(const proposal of proposals.sort((a,b)=>b.at-a.at)){
   if(proposal.at>now||historyOnly&&!proposal.legacy)continue;
   const window=notificationWindow(proposal.at,settings),ready=window.at;
   if(ready>now)continue;
   if(ready<=since&&(historyOnly||newer-ready>=interval))return ids;
   ids.add(proposal.id);
   // Scope is checked during hydration, before combining different cards.
   if(legacy&&proposal.legacy&&ready>since)legacy.set(proposal.id,extendWindow(legacy.get(proposal.id),window));
   newer=ready;
  }
  // Quiet polls need only the bounded overlap range, never the admission chain.
  if(historyOnly||newer-from>=interval)return ids;
  before=from;
 }
}

/** A quiet card has no initial proposal. Each explicit alarm starts at its own
 * time. Later decisions can end it but cannot move an already admitted slot. */
export function admittedSlots(cards:Card[],settings:NotificationSettings,now:number){
  const candidates:{id:string;card?:Card;at:number;expires:number;proposedAt:number}[]=[];
  for(const card of cards){
   // Passive reading never reserves a reminder slot, including legacy cards.
   if(card.track==='browsing')continue;
   const origin=card.origin?Date.parse(card.origin):undefined;
   const changes=[undefined,...card.feedback.filter(value=>value.action==='later'||value.action==='correct')];
   const stop=card.feedback.filter(value=>value.action==='ignore'||value.action==='never_remind');
   let readAt=card.readAt;
   for(let index=changes.length-1;index>=0;index--){
    const change=changes[index],next=changes[index+1];
    // Explicit rearming clears the head's read time. Earlier proposals must
    // still see any read that prevented them reaching the end of quiet hours.
    if(next?.remind||next?.replacedAt||next?.previousReadAt)readAt=next.previousReadAt??null;
    // Ordinary Later can postpone an existing host reminder, never arm a quiet card.
    let proposedAt=change?.replacedAt?undefined:origin;
    if(change){
     if(change.action!=='later'||!change.until||proposedAt===undefined&&!change.remind&&!change.replacedAt)continue;
     proposedAt=Math.max(proposedAt??-Infinity,Date.parse(change.createdAt),Date.parse(change.until));
    }
    if(proposedAt===undefined||!Number.isFinite(proposedAt))continue;
    const {at:ready,expires}=notificationWindow(proposedAt,settings,card.expiresAt);
    // A decision made before a future due time prevents that occurrence;
    // a decision made after it retains the reservation for rate limiting.
    if(ready>now||ready>=expires||next&&ready>Date.parse(next.createdAt)||readAt&&Date.parse(readAt)<ready||
     stop.some(value=>Date.parse(value.createdAt)<ready)||card.state==='resolved'&&Date.parse(card.currentVersionAt)<ready)continue;
    // A replacement or pause before the end of quiet hours cancels the
    // proposal. Afterwards it only bounds the last possible display time.
    const ended=change?.replacedAt??card.pausedAt;
    const end=ended?Date.parse(ended):Infinity;
    if(ready>end)continue;
    const blocked=ended||next||card.state!=='open'||card.readAt!==null||stop.length>0;
    candidates.push({id:card.id,card:blocked?undefined:card,at:ready,expires:Math.min(expires,end),proposedAt});
   }
  }
  // Equal due times (e.g. a quiet window ending) coalesce to the most recent
  // proposal. Reservations come from current cards, including read/resolved ones;
  // polling never writes a delivery record or consumes an unread item.
  candidates.sort((a,b)=>a.at-b.at||Number(!a.card)-Number(!b.card)||b.proposedAt-a.proposedAt||a.id.localeCompare(b.id));
  const interval=settings.minIntervalMinutes*60_000;
  let latest:typeof candidates[number]|undefined,previous:typeof latest;
  for(const candidate of candidates)if(!latest||candidate.at-latest.at>=interval){
   previous=latest;
   latest=candidate;
  }
  return {latest,previous:previous&&{expires:previous.expires}};
}

/** A snapshot over the card store, not an inbox or a record of delivery. Card
 * identity, revision, evidence, feedback and read state remain in that store. */
export class AssistantNotifications {
 constructor(private readonly cards:AssistantCards,private readonly settings:()=>NotificationSettings,private readonly now=()=>Date.now()){
  cards.bindNotificationSettings(settings);
 }
 async snapshot(scope:QueryScope){
  const settings=notificationSettingsSchema.parse(this.settings()),now=this.now();
  const quiet=!settings.enabled||quietWindow(now,settings)!==undefined;
  return this.cards.withNotificationCandidates(scope,now,settings,(cards,legacy)=>this.project(cards,scope,now,settings,legacy),quiet);
 }
 private async project(cards:Card[],scope:QueryScope,now:number,settings:NotificationSettings,legacy?:NotificationWindow){
  const {latest,previous}=admittedSlots(cards,settings,now);
  const interval=settings.minIntervalMinutes*60_000;
  const remember=(offer?:NotificationWindow)=>this.cards.legacyNotificationWindow(scope,{
   offer,legacy,interval,now,discardBefore:now-MAX_AGE_MS-MAX_NOTIFICATION_INTERVAL_MINUTES*60_000,
  });
  // An empty snapshot may be the only time the old evidence is still visible.
  const empty=async()=>{if(legacy)await remember();return {items:[]};};
  if(!latest?.card)return empty();
  // One slot cannot outlive the next slot. This prevents an older alert from
  // resurfacing after a newer one was read or withdrawn while offline.
  const {expires}=latest;
  const eligibleAt=new Date(latest.at).toISOString(),expiresAt=new Date(expires).toISOString();
  if(assistantDecision({kind:'clock',scheduledAt:eligibleAt,expiresAt,now})!=='remind')return empty();
  const item={id:latest.card.id,revision:latest.card.revision,title:latest.card.title,reason:latest.card.reason,eligibleAt,expiresAt};
  const clipped=expires-latest.at!==interval;
  // Six-field clients infer the gap from expiry. Check the admitted slot
  // and the longest surviving window in this scope, even if its card vanished.
  const safe=await remember(clipped&&previous&&previous.expires+interval>now?undefined:{at:latest.at,expires});
  if(!clipped)return {items:[item]};
  const event={...item,minIntervalMinutes:settings.minIntervalMinutes};
  return safe?{items:[event]}:{items:[],intervalItem:event};
 }
}
