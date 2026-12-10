export interface CallRecordingMetadata {
  readonly isCallRecording:boolean;
  readonly contactName?:string;
  readonly phoneNumber?:string;
  readonly localTimestamp?:string;
  readonly isServiceNumber:boolean;
  readonly filenameTerms:string[];
}

const SERVICE_NUMBER_PATTERN=/^(?:100\d{2}|95\d{3,5}|96\d{3,5}|400\d{7}|800\d{7}|110|119|120|122|123\d{2}|106\d{5,})$/;
const PURE_PHONE_PATTERN=/^(?:\+?\d[\d\s-]{5,18}\d)$/;

function stripExtension(name:string):string {
  const base=name.split(/[\\/]/).pop()??name;
  return base.replace(/\.[a-z0-9]{1,8}$/i,'').trim();
}

function formatCompactTimestamp(digits:string):string|undefined {
  if(!/^\d{14}$/.test(digits))return undefined;
  const y=digits.slice(0,4),m=digits.slice(4,6),d=digits.slice(6,8),H=digits.slice(8,10),M=digits.slice(10,12),S=digits.slice(12,14);
  const year=Number(y),month=Number(m),day=Number(d),hour=Number(H),minute=Number(M),second=Number(S);
  if(year<2000||year>2100||month<1||month>12||day<1||day>31||hour>23||minute>59||second>59)return undefined;
  return `${y}-${m}-${d}T${H}:${M}:${S}`;
}

function normalizePhone(raw:string):string {
  return raw.replace(/[\s-]+/g,'').trim();
}

function extractTerms(contactName?:string):string[] {
  if(!contactName)return [];
  const cleaned=contactName.replace(/[()（）【】[\]_,，。！？!?]+/g,' ').trim();
  if(!cleaned||PURE_PHONE_PATTERN.test(cleaned))return [];
  const parts=cleaned.split(/\s+/).filter(part=>part.length>=2&&part.length<=32);
  return [...new Set([cleaned,...parts])].slice(0,6);
}

/** Deterministic parser for common Android/iOS call recording filename conventions.
 * Never invents personal identities; extracts only explicit filename tokens. */
export function parseCallRecordingFilename(filename:string):CallRecordingMetadata {
  const stem=stripExtension(filename);
  // Pattern 1: "<Contact>(<Phone>)_<YYYYMMDDHHMMSS>" (e.g., MIUI / HyperOS / ColorOS)
  let match=/^(.+?)\(([+\d\s-]{3,20})\)_(\d{14})(?:_\d+)?$/.exec(stem);
  if(match){
    const rawContact=match[1].trim(),phone=normalizePhone(match[2]),localTimestamp=formatCompactTimestamp(match[3]);
    const contactName=PURE_PHONE_PATTERN.test(rawContact)?undefined:rawContact;
    return {
      isCallRecording:true,
      ...(contactName?{contactName}:{}),
      phoneNumber:phone,
      ...(localTimestamp?{localTimestamp}:{}),
      isServiceNumber:SERVICE_NUMBER_PATTERN.test(phone),
      filenameTerms:extractTerms(contactName),
    };
  }
  // Pattern 2: "<Phone>_<YYYYMMDDHHMMSS>" (including 3-5 digit service shortcodes like 10086/95555)
  match=/^([+\d][\d\s-]{1,18}\d)_(\d{14})(?:_\d+)?$/.exec(stem);
  if(match){
    const phone=normalizePhone(match[1]),localTimestamp=formatCompactTimestamp(match[2]);
    return {
      isCallRecording:true,
      phoneNumber:phone,
      ...(localTimestamp?{localTimestamp}:{}),
      isServiceNumber:SERVICE_NUMBER_PATTERN.test(phone),
      filenameTerms:[],
    };
  }
  // Pattern 3: "<Contact>_<YYYYMMDD>_<HHMMSS>" or "<Contact>-<YYYYMMDD>-<HHMMSS>"
  match=/^(.+?)[_-](\d{8})[_-](\d{6})$/.exec(stem);
  if(match){
    const rawContact=match[1].trim(),localTimestamp=formatCompactTimestamp(match[2]+match[3]);
    const phone=PURE_PHONE_PATTERN.test(rawContact)?normalizePhone(rawContact):undefined;
    const contactName=phone?undefined:rawContact;
    return {
      isCallRecording:Boolean(localTimestamp),
      ...(contactName?{contactName}:{}),
      ...(phone?{phoneNumber:phone}:{}),
      ...(localTimestamp?{localTimestamp}:{}),
      isServiceNumber:Boolean(phone&&SERVICE_NUMBER_PATTERN.test(phone)),
      filenameTerms:extractTerms(contactName),
    };
  }
  // Pattern 4: "<YYYY-MM-DD HH-MM-SS>_<Contact>"
  match=/^(\d{4})-(\d{2})-(\d{2})[\s_T](\d{2})[:-](\d{2})[:-](\d{2})[_-](.+)$/.exec(stem);
  if(match){
    const localTimestamp=formatCompactTimestamp(match[1]+match[2]+match[3]+match[4]+match[5]+match[6]);
    const rawContact=match[7].trim();
    const phone=PURE_PHONE_PATTERN.test(rawContact)?normalizePhone(rawContact):undefined;
    const contactName=phone?undefined:rawContact;
    return {
      isCallRecording:Boolean(localTimestamp),
      ...(contactName?{contactName}:{}),
      ...(phone?{phoneNumber:phone}:{}),
      ...(localTimestamp?{localTimestamp}:{}),
      isServiceNumber:Boolean(phone&&SERVICE_NUMBER_PATTERN.test(phone)),
      filenameTerms:extractTerms(contactName),
    };
  }
  return {isCallRecording:false,isServiceNumber:false,filenameTerms:[]};
}
