/** Offsets are UTF-16 code units. A boundary cannot divide a surrogate pair. */
export function isUtf16Boundary(text:string,at:number){
  if(!Number.isSafeInteger(at)||at<0||at>text.length)return false;
  const left=text.charCodeAt(at-1),right=text.charCodeAt(at);
  return !(left>=0xd800&&left<=0xdbff&&right>=0xdc00&&right<=0xdfff);
}

// In Unicode mode a valid pair is one scalar outside this character class.
export const isWellFormedUtf16=(text:string)=>!/[\uD800-\uDFFF]/u.test(text);

/** Never widen a requested interval. A nonempty tail must make progress. */
export function readUtf16Range(value:string,offset:number,length:number){
  if(!isUtf16Boundary(value,offset)||!Number.isSafeInteger(length)||length<1)return;
  let end=Math.min(offset+length,value.length);
  if(!isUtf16Boundary(value,end))end--;
  if(end===offset&&offset<value.length)return;
  const text=value.slice(offset,end);
  if(!isWellFormedUtf16(text))return;
  return {text,textRange:{offset,total:value.length,nextOffset:end<value.length?end:null}};
}
