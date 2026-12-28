import type {QueryScope} from '@mote/shared';
import {parseCallRecordingFilename} from '@mote/shared';
import type {EvidenceStore as Store} from './evidence-store.js';
import type {EvidenceReader} from './evidence-reader.js';
import type {OwnerIdentityService} from './owner-identity.js';
import type {AssistantCards} from './assistant-cards.js';
import type {AssistantCommitments} from './assistant-commitments.js';

const CJK_STOPWORDS=new Set('日常 复盘 记录 讨论 分享 梳理 通话 录音 工作 相关 事项 问题 情况 内容 状态 经历 体验 安排 计划 规划 思考 随想 见闻 闲聊 个人 今天 昨天 明天 最近 这次 这个 那个 一些 一下 一个 我们 他们 自己 怎么 什么 以后 之后 之前 现在 已经 还是 可能 应该 需要 可以 没有 不是 就是 因为 所以 如果 但是 然后 以及 关于 方面 时候 地方 东西 事情'.split(' '));
const ASCII_STOPWORDS=new Set([
  'the','and','for','with','from','that','this','have','will','are','was','were','not','but',
  'mp3','m4a','wav','zip','json','txt','call','rec','record','recording','session','soundcore','work',
  'local','file','files','note','notes','chat','test','tests','src','apps','server','web',
]);

export interface ContextRecallInput {
  readonly titles:readonly string[];
  readonly excerpts:readonly string[];
  readonly asOf:string;
  readonly materialContentMs?:number;
  readonly excludeMaterialIds?:ReadonlySet<string>;
  readonly maxMemories?:number;
  readonly maxRelatedMaterials?:number;
  readonly maxMatchedCards?:number;
  readonly maxMatchedCommitments?:number;
}

export interface RecalledMemoryItem {
  readonly id:string;
  readonly version:number;
  readonly fingerprint:string;
  readonly layer:'memory'|'observation';
  readonly admission:import('./memory-schema.js').Memory['admission'];
  readonly title:string;
  readonly statement:string;
  readonly uncertainty?:string;
  readonly validFrom?:string;
  readonly validUntil?:string;
  readonly evidenceIds:string[];
  readonly matchedTerm:string;
}

export interface RelatedMaterialLead {
  readonly materialId:string;
  readonly ref:string;
  readonly title:string;
  readonly at:string;
  readonly matchedTerm:string;
  readonly captureId?:string;
}

export interface ContextRecallResult {
  readonly terms:string[];
  readonly memories:RecalledMemoryItem[];
  readonly matchedCardIds:string[];
  readonly matchedCommitmentIds:string[];
  readonly relatedMaterials:RelatedMaterialLead[];
  readonly evidenceIds:string[];
  readonly stage2MaxToolCalls:number;
}

function addTerm(target:string[],seen:Set<string>,raw:string,limit:number){
  const clean=raw.trim();
  if(!clean||clean.length<2||clean.length>32)return;
  const key=clean.toLocaleLowerCase();
  if(seen.has(key)||CJK_STOPWORDS.has(clean)||ASCII_STOPWORDS.has(key))return;
  if(/^\d+$/.test(clean))return;
  seen.add(key);
  target.push(clean);
  if(target.length>limit)target.length=limit;
}

/** Deterministic entity & keyword extraction for Stage-1 pre-recall.
 * Prioritizes explicit call-recording contacts, known people (expanding aliases
 * such as "陈明" <-> "陈铭"), and distinctive title/excerpt proper nouns. */
export function extractRecallTerms(
  input:{titles:readonly string[];excerpts:readonly string[];ownerIdentity?:Pick<OwnerIdentityService,'get'|'findKnownPerson'>},
  limit=8,
):string[] {
  const entities:string[]=[],keywords:string[]=[],seen=new Set<string>();
  const profile=input.ownerIdentity?.get();

  // 1. Call-recording contacts + known-person alias expansion
  for(const title of input.titles){
    const meta=parseCallRecordingFilename(title);
    if(meta.contactName&&!meta.isServiceNumber){
      addTerm(entities,seen,meta.contactName,limit);
      const known=input.ownerIdentity?.findKnownPerson(meta.contactName,meta.phoneNumber);
      if(known){
        addTerm(entities,seen,known.name,limit);
        for(const alias of known.aliases)addTerm(entities,seen,alias,limit);
      }
    }
    for(const term of meta.filenameTerms)addTerm(entities,seen,term,limit);
  }

  // 2. Known people mentioned in titles or excerpts
  const combinedText=[...input.titles,...input.excerpts.map(e=>e.slice(0,1500))].join('\n');
  if(profile?.knownPeople.length){
    for(const person of profile.knownPeople){
      const names=[person.name,...person.aliases].filter(n=>n.length>=2);
      if(names.some(n=>combinedText.includes(n))){
        addTerm(entities,seen,person.name,limit);
        for(const alias of person.aliases)addTerm(entities,seen,alias,limit);
      }
    }
  }

  // 3. Distinctive tokens from titles (proper nouns, products, companies, projects)
  for(const title of input.titles){
    const stripped=title.replace(/\(\d{5,}\)/g,' ').replace(/_\d{14}\.[a-z0-9]+$/i,' ').replace(/^\d{2,4}[-_]\d{2}(?:[-_]\d{2})?\s*/,'');
    for(const match of stripped.matchAll(/[A-Za-z][A-Za-z0-9_.-]{2,24}/g)){
      addTerm(keywords,seen,match[0],limit);
    }
    // Split Chinese title into clauses and extract concise salient phrases
    for(const chunk of stripped.split(/[\s:：,，。、！？!?（）()【】[\]「」『』/|—–-]+/)){
      const trimmed=chunk.trim();
      if(trimmed.length>=2&&trimmed.length<=12&&/[\u4e00-\u9fff]/.test(trimmed)){
        addTerm(keywords,seen,trimmed,limit);
      }
    }
  }

  // 4. Salient repeated entities in excerpts (quoted terms or ASCII identifiers)
  for(const excerpt of input.excerpts){
    const slice=excerpt.slice(0,1800);
    for(const match of slice.matchAll(/[「『“"《]([^」』”"》\n]{2,16})[」』”"》]/g)){
      addTerm(keywords,seen,match[1]!,limit);
    }
  }

  return [...entities,...keywords].slice(0,limit);
}

/** Central Two-Stage Context Recall Service:
 * - Stage 1 (deterministic pre-recall): pulls entity/keyword-matched Memories
 *   (including BOTH 'memory' AND 'observation' layers), chronologically related
 *   materials, and matching open cards/commitments for lifecycle updates/resolves.
 * - Stage 2 (bounded agent read): authorizes read ranges and caps model-initiated
 *   follow-up evidence reads at 3 calls. */
export class ContextRecallService {
  constructor(
    private readonly store:Store,
    private readonly reader:EvidenceReader,
    private readonly options:{
      ownerIdentity?:Pick<OwnerIdentityService,'get'|'findKnownPerson'>;
      cards?:Pick<AssistantCards,'review'>;
      commitments?:Pick<AssistantCommitments,'page'>;
    }={},
  ){}

  async recall(
    input:ContextRecallInput,
    allowsAutomatic:(ids:readonly string[])=>boolean|Promise<boolean>,
  ):Promise<ContextRecallResult> {
    const terms=extractRecallTerms({
      titles:input.titles,
      excerpts:input.excerpts,
      ownerIdentity:this.options.ownerIdentity,
    },8);
    const maxMemories=input.maxMemories??16;
    const maxRelatedMaterials=input.maxRelatedMaterials??6;
    const maxMatchedCards=input.maxMatchedCards??20;
    const maxMatchedCommitments=input.maxMatchedCommitments??15;

    const memoriesById=new Map<string,RecalledMemoryItem>();
    const evidenceIds=new Set<string>();
    const allScope:QueryScope={kind:'all'};

    // Stage 1A: Entity/keyword memory recall across BOTH 'memory' AND 'observation' layers
    for(const term of terms){
      if(memoriesById.size>=maxMemories)break;
      try{
        const page=await this.reader.memoryPageAsync({
          query:term,
          status:'published',
          layer:'all',
          includeHistory:false,
          includeStale:false,
          level:'detail',
          asOf:input.asOf,
          limit:6,
        },false);
        for(const item of page.items){
          if(!('evidence' in item)||memoriesById.has(item.id)||memoriesById.size>=maxMemories)continue;
          const depIds=[item.id,...item.evidenceIds];
          if(!await allowsAutomatic(depIds))continue;
          memoriesById.set(item.id,{
            id:item.id,
            version:item.version,
            fingerprint:item.fingerprint,
            layer:item.admission.layer,admission:item.admission,
            title:item.title,
            statement:item.statement,
            ...(item.uncertainty?{uncertainty:item.uncertainty}:{}),
            ...(item.validFrom?{validFrom:item.validFrom}:{}),
            ...(item.validUntil?{validUntil:item.validUntil}:{}),
            evidenceIds:[...item.evidenceIds],
            matchedTerm:term,
          });
          for(const id of item.evidenceIds)evidenceIds.add(id);
        }
      }catch{/* Best-effort recall never breaks primary analysis. */}
    }

    // Stage 1B: Recall related open cards & commitments matching entities/keywords
    // so new materials can update or resolve older open items outside top-30 recency.
    const matchedCardIds:string[]=[];
    const lowerTerms=terms.map(t=>t.toLocaleLowerCase());
    if(this.options.cards&&lowerTerms.length){
      try{
        const reviewed=(await this.options.cards.review(allScope,100,{staleMode:'suppression_only'})).items;
        for(const card of reviewed){
          if(matchedCardIds.length>=maxMatchedCards)break;
          if(card.state!=='open'||card.evidenceStale||!await allowsAutomatic(card.evidenceDependencies.ids))continue;
          const hay=`${card.title}\n${card.body}\n${card.subject??''}`.toLocaleLowerCase();
          if(lowerTerms.some(t=>hay.includes(t))){
            matchedCardIds.push(card.id);
            for(const id of card.evidenceDependencies.ids)evidenceIds.add(id);
          }
        }
      }catch{/* Ignore non-critical card scan failure. */}
    }

    const matchedCommitmentIds:string[]=[];
    if(this.options.commitments&&lowerTerms.length){
      try{
        const page=await this.options.commitments.page({scope:allScope,limit:60});
        for(const item of page.items){
          if(matchedCommitmentIds.length>=maxMatchedCommitments)break;
          if(['completed','cancelled'].includes(item.status)||!await allowsAutomatic(item.evidenceDependencies.ids))continue;
          const hay=`${item.title}\n${item.timeline.map(e=>e.summary).join(' ')}`.toLocaleLowerCase();
          if(lowerTerms.some(t=>hay.includes(t))){
            matchedCommitmentIds.push(item.id);
            for(const id of item.evidenceDependencies.ids)evidenceIds.add(id);
          }
        }
      }catch{/* Ignore non-critical commitment scan failure. */}
    }

    // Stage 1C: Recall chronologically related / subsequent materials matching entities
    const relatedMaterials:RelatedMaterialLead[]=[];
    const seenMat=new Set<string>(input.excludeMaterialIds??[]);
    const db=this.store.db;
    if(terms.length){
      const minAtIso=input.materialContentMs!==undefined
        ?new Date(input.materialContentMs-2*86_400_000).toISOString()
        :undefined;
      for(const term of terms.slice(0,5)){
        if(relatedMaterials.length>=maxRelatedMaterials)break;
        const like=`%${term.replace(/[%_\\]/g,'\\$&')}%`;
        const rows=await db.all<{id:string;revision:string;at:Date;title:string;capture_id:string}>(`
          SELECT h.item_id AS id,h.revision,
                 COALESCE((h.metadata_json->>'last_at')::timestamptz,(h.metadata_json->>'first_at')::timestamptz,h.updated_at) AS at,
                 COALESCE(c.payload_json->>'windowTitle',h.metadata_json->>'external_id') AS title,c.id AS capture_id
          FROM material_state h
          JOIN evidence_links m ON m.owner_type='material_rev' AND m.owner_id=h.item_id||'@'||h.revision AND m.target_type='capture'
          JOIN items c ON c.id=SUBSTR(m.target_id,9) AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL AND NOT c.privacy_excluded
          WHERE h.kind='material_head' AND h.current AND (h.metadata_json->>'sequence')::bigint>=COALESCE((h.metadata_json->>'min_visible_sequence')::bigint,1)
            AND (h.metadata_json->>'external_id' ILIKE $1 OR c.payload_json->>'windowTitle' ILIKE $1)
            AND ($2::timestamptz IS NULL OR COALESCE((h.metadata_json->>'last_at')::timestamptz,(h.metadata_json->>'first_at')::timestamptz,h.updated_at)>=$2)
          ORDER BY at DESC,h.item_id,c.id LIMIT 6
        `,[like,minAtIso??null]);
        for(const row of rows){
          if(seenMat.has(row.id)||relatedMaterials.length>=maxRelatedMaterials)continue;
          const ref=`material:${row.id}@${row.revision}`;
          if(!await allowsAutomatic([row.capture_id])||!await this.reader.queryMaterialReference(ref,allScope))continue;
          seenMat.add(row.id);
          relatedMaterials.push({
            materialId:row.id,
            ref:`material:${row.id}@${row.revision}`,
            title:String(row.title||'').slice(0,160),
            at:row.at.toISOString(),
            matchedTerm:term,
            ...(row.capture_id?{captureId:row.capture_id}:{}),
          });
          if(row.capture_id)evidenceIds.add(row.capture_id);
        }
      }
    }

    if(evidenceIds.size&&(!await allowsAutomatic([...evidenceIds])||!await this.reader.contextDependenciesAllowed([...evidenceIds]))){
      return {terms,memories:[],matchedCardIds:[],matchedCommitmentIds:[],relatedMaterials:[],evidenceIds:[],stage2MaxToolCalls:3};
    }
    return {
      terms,
      memories:[...memoriesById.values()],
      matchedCardIds,
      matchedCommitmentIds,
      relatedMaterials,
      evidenceIds:[...evidenceIds].sort(),
      stage2MaxToolCalls:3,
    };
  }
}
