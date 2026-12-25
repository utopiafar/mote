export interface AssistantCardSummary {
  id: string;
  kind: string;
  state: 'open' | 'resolved';
  title: string;
  excerpt: string;
  createdAt: string;
  resolvedAt: string | null;
  evidenceIds?: string[];
}

export interface EvidenceBody {
  evidence?: Array<{ id?: string; sourceId?: string; deviceId?: string }>;
  evidenceIds?: string[];
  sourceContextDependencies?: Array<{ sourceId: string }>;
}

export function touchesExcluded(body: EvidenceBody, excluded: ReadonlySet<string>): boolean {
  return Boolean(body.sourceContextDependencies?.some(pin => excluded.has(pin.sourceId)) ||
    body.evidence?.some(item => (item.sourceId && excluded.has(item.sourceId)) ||
      (item.deviceId && excluded.has(`device:${item.deviceId}`))));
}

export function visibleCardText(body:EvidenceBody&{title?:string;gist?:string;body?:string},excluded:ReadonlySet<string>){
  if(typeof body.title!=='string'||!body.title.trim()||touchesExcluded(body,excluded))return;
  const text=body.gist||body.body;
  return {title:body.title.slice(0,160),excerpt:typeof text==='string'?text.slice(0,400):''};
}
