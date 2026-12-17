import {createHash} from 'node:crypto';
import type {AmbientContext,AmbientOwnerIdentity,AttributionContext} from './material-context.js';
import type {KnownPerson,OwnerIdentityProfile} from './owner-identity.js';

declare const contentHashBrand:unique symbol;
declare const inputStampBrand:unique symbol;
declare const draftCacheKeyBrand:unique symbol;

/** SHA-256 hex digest covering only raw content/bytes and range offsets (stable anchor). */
export type ContentHash=string&{readonly [contentHashBrand]:'ContentHash'};
/** SHA-256 hex digest covering `ContentHash` plus persisted attribution/annotation semantics. */
export type InputStamp=string&{readonly [inputStampBrand]:'InputStamp'};
/** SHA-256 hex digest covering `InputStamp`, `RecipePin`, and relevant `AmbientContext` slice. */
export type DraftCacheKey=string&{readonly [draftCacheKeyBrand]:'DraftCacheKey'};

/** Deterministic sorted-key JSON serialization omitting `undefined` object entries. */
export function canonicalFingerprintJson(value:unknown):string {
  if(value===null||typeof value!=='object')return JSON.stringify(value);
  if(Array.isArray(value))return '['+value.map(item=>item===undefined?'null':canonicalFingerprintJson(item)).join(',')+']';
  const entries=Object.entries(value as Record<string,unknown>)
    .filter(([,item])=>item!==undefined)
    .sort(([a],[b])=>a.localeCompare(b));
  return '{'+entries.map(([key,item])=>JSON.stringify(key)+':'+canonicalFingerprintJson(item)).join(',')+'}';
}

function sha256Hex(value:unknown):string {
  return createHash('sha256').update(typeof value==='string'?value:canonicalFingerprintJson(value)).digest('hex');
}

function normalizeIdentityToken(value:string):string {
  return value.trim().toLocaleLowerCase().replace(/[\s\-_()（）【】[\]·.,，。]+/g,'');
}

function normalizePhoneToken(value:string):string {
  return value.replace(/[\s\-()+]/g,'').trim();
}

/** Single shared 12-field check for whether persisted `AttributionContext`
 * carries any non-default semantic attribution or declaration. */
export function hasMeaningfulAttribution(context:AttributionContext|undefined):boolean {
  return Boolean(
    context&&(
      context.basis!=='default'||
      context.correction||
      context.sourceDeclaration||
      context.materialDeclarations||
      context.declarations||
      context.ownerStatements||
      context.importDeclarations||
      context.importStatements||
      context.sourceContextDeclarations?.length||
      context.sourceContextStatements?.length||
      context.recordContextDeclarations?.length||
      context.recordContextStatements?.length
    ),
  );
}

export interface ContentHashInput {
  readonly id?:string;
  readonly text?:string;
  readonly bytes?:Uint8Array;
  readonly contentDigest?:string;
  readonly offset?:number;
  readonly length?:number;
  readonly imageSha256?:string;
}

/** Compute a stable content anchor hash from raw content/bytes and range offsets only.
 * Never mixes timestamps, metadata, `AttributionContext`, or `AmbientContext`. */
export function computeContentHash(input:ContentHashInput):ContentHash {
  const bytesDigest=input.bytes?createHash('sha256').update(input.bytes).digest('hex'):null;
  return sha256Hex([
    'mote-content-hash@1',
    input.id??null,
    input.text??null,
    bytesDigest,
    input.contentDigest??null,
    input.offset??null,
    input.length??null,
    input.imageSha256??null,
  ]) as ContentHash;
}

export interface InputStampInput {
  readonly contentHash:ContentHash;
  readonly attributionContext?:AttributionContext;
  readonly annotationRevision?:number;
  readonly annotationsDigest?:string;
  readonly metadataDigest?:string;
  readonly extra?:readonly unknown[];
}

/** Compute a persisted input stamp for pre-schedule admission and commit checks.
 * Combines `ContentHash` with persisted attribution/annotation semantics only. */
export function computeInputStamp(input:InputStampInput):InputStamp {
  const attribution=hasMeaningfulAttribution(input.attributionContext)?input.attributionContext:null;
  return sha256Hex([
    'mote-input-stamp@1',
    input.contentHash,
    attribution,
    input.annotationRevision??null,
    input.annotationsDigest??null,
    input.metadataDigest??null,
    ...(input.extra?.length?[input.extra]:[]),
  ]) as InputStamp;
}

export interface RecipePin {
  readonly id:string;
  readonly version:string;
  readonly contract?:string|null;
  readonly fingerprint?:string;
  readonly modelFingerprint?:string;
}

export type MatchedKnownPerson=Pick<KnownPerson,'id'|'name'|'aliases'|'phoneNumbers'|'relation'>;

export interface AmbientContextSlice {
  readonly selfProfileHash:string|null;
  readonly matchedKnownPeople:readonly MatchedKnownPerson[];
  readonly voiceprintSpeakers:NonNullable<AmbientContext['voiceprintSpeakers']>;
  readonly callParticipantContext:AmbientContext['callParticipantContext']|null;
}

export type SelfProfileInput=
  |Pick<AmbientOwnerIdentity,'confirmed'|'canonicalName'|'aliases'|'personalMonologueIsOwner'>
  |Pick<OwnerIdentityProfile,'confirmed'|'canonicalName'|'aliases'|'rules'>;

/** Compute the self-only portion of owner identity (strictly excludes `knownPeople`). */
export function computeOwnerSelfProfileHash(identity:SelfProfileInput|undefined):string|null {
  if(!identity||!identity.confirmed)return null;
  const personalMonologueIsOwner='rules' in identity
    ?identity.rules.personalRecordingMonologueIsOwner
    :Boolean(identity.personalMonologueIsOwner);
  return sha256Hex([
    'mote-owner-self-profile@1',
    true,
    identity.canonicalName??'',
    [...(identity.aliases??[])].sort((a,b)=>a.localeCompare(b)),
    personalMonologueIsOwner,
  ]);
}

/** Select only `knownPeople` actually referenced by this material's call context,
 * title, voiceprint labels, or text so adding an unrelated contact never
 * invalidates unrelated draft caches across the vault. */
export function selectMatchedKnownPeople(
  knownPeople:readonly KnownPerson[]|undefined,
  signals:{
    readonly contactNames?:readonly (string|undefined)[];
    readonly phoneNumbers?:readonly (string|undefined)[];
    readonly titles?:readonly (string|undefined)[];
    readonly text?:string;
  },
):MatchedKnownPerson[] {
  if(!knownPeople?.length)return [];
  const names=new Set<string>();
  for(const raw of signals.contactNames??[]){
    const norm=raw?normalizeIdentityToken(raw):'';
    if(norm)names.add(norm);
  }
  const phones=new Set<string>();
  for(const raw of signals.phoneNumbers??[]){
    const norm=raw?normalizePhoneToken(raw):'';
    if(norm)phones.add(norm);
  }
  const haystack=[...(signals.titles??[]).filter((t):t is string=>Boolean(t)),signals.text??''].join('\n');
  const haystackLower=haystack.toLocaleLowerCase();
  const haystackDigits=haystack.replace(/[\s\-()+]/g,'');

  const matched:MatchedKnownPerson[]=[];
  for(const person of knownPeople){
    const personNames=[person.name,...person.aliases];
    let hit=false;
    for(const phone of person.phoneNumbers){
      const norm=normalizePhoneToken(phone);
      if(!norm)continue;
      if(phones.has(norm)||(norm.length>=5&&haystackDigits.includes(norm))){hit=true;break;}
    }
    if(!hit){
      for(const candidate of personNames){
        const norm=normalizeIdentityToken(candidate);
        if(!norm)continue;
        if(names.has(norm)){hit=true;break;}
        const trimmed=candidate.trim().toLocaleLowerCase();
        if(trimmed.length>=2&&haystackLower.includes(trimmed)){hit=true;break;}
      }
    }
    if(hit){
      matched.push({
        id:person.id,
        name:person.name,
        aliases:[...person.aliases].sort((a,b)=>a.localeCompare(b)),
        phoneNumbers:[...person.phoneNumbers].map(normalizePhoneToken).filter(Boolean).sort((a,b)=>a.localeCompare(b)),
        ...(person.relation!==undefined?{relation:person.relation}:{}),
      });
    }
  }
  return matched.sort((a,b)=>a.id.localeCompare(b.id));
}

export function buildAmbientContextSlice(input:{
  readonly ambientContext?:AmbientContext;
  readonly selfProfileHash?:string|null;
  readonly ownerProfile?:SelfProfileInput;
  readonly matchedKnownPeople?:readonly MatchedKnownPerson[];
}):AmbientContextSlice {
  const selfProfileHash=input.selfProfileHash!==undefined
    ?input.selfProfileHash
    :computeOwnerSelfProfileHash(input.ownerProfile??input.ambientContext?.ownerIdentity);
  const voiceprintSpeakers=[...(input.ambientContext?.voiceprintSpeakers??[])]
    .sort((a,b)=>a.speakerLabel.localeCompare(b.speakerLabel)||a.name.localeCompare(b.name));
  const matchedKnownPeople=[...(input.matchedKnownPeople??[])]
    .map(person=>({
      id:person.id,
      name:person.name,
      aliases:[...person.aliases].sort((a,b)=>a.localeCompare(b)),
      phoneNumbers:[...person.phoneNumbers].sort((a,b)=>a.localeCompare(b)),
      ...(person.relation!==undefined?{relation:person.relation}:{}),
    }))
    .sort((a,b)=>a.id.localeCompare(b.id));
  return {
    selfProfileHash,
    matchedKnownPeople,
    voiceprintSpeakers,
    callParticipantContext:input.ambientContext?.callParticipantContext??null,
  };
}

export interface DraftCacheKeyInput {
  readonly inputStamp:InputStamp;
  readonly recipe:RecipePin;
  readonly ambientContext?:AmbientContext;
  readonly selfProfileHash?:string|null;
  readonly matchedKnownPeople?:readonly MatchedKnownPerson[];
  readonly extra?:readonly unknown[];
}

/** Compute an extract -> review draft cache key.
 * Splits `ownerIdentity` into `selfProfileHash` + material-matched `matchedKnownPeople`
 * so adding an unrelated contact leaves unrelated drafts intact, while confirming
 * owner identity or matching a voiceprint/contact invalidates the stale draft. */
export function computeDraftCacheKey(input:DraftCacheKeyInput):DraftCacheKey {
  const slice=buildAmbientContextSlice({
    ambientContext:input.ambientContext,
    selfProfileHash:input.selfProfileHash,
    matchedKnownPeople:input.matchedKnownPeople,
  });
  return sha256Hex([
    'mote-draft-cache-key@1',
    input.inputStamp,
    {
      id:input.recipe.id,
      version:input.recipe.version,
      contract:input.recipe.contract??null,
      fingerprint:input.recipe.fingerprint??null,
      modelFingerprint:input.recipe.modelFingerprint??null,
    },
    slice,
    ...(input.extra?.length?[input.extra]:[]),
  ]) as DraftCacheKey;
}
