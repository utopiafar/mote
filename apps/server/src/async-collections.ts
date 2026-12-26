// Keep the order, early exits and bounded concurrency of the policy checks.
// Some visitors build up one transaction-local proof while they read.
type Visit<T,R> = (value:T,index:number)=>Promise<R>;
export async function asyncMap<T,R>(values:readonly T[],visit:Visit<T,R>):Promise<R[]> {
  const results:R[]=[];
  for(const [index,value] of values.entries())results.push(await visit(value,index));
  return results;
}
export async function asyncFlatMap<T,R>(values:readonly T[],visit:Visit<T,R|readonly R[]>):Promise<R[]> {
  const results:R[]=[];
  for(const [index,value] of values.entries()){
    const part=await visit(value,index);
    if(Array.isArray(part))results.push(...part);
    else results.push(part as R);
  }
  return results;
}
export async function asyncFilter<T>(values:readonly T[],visit:Visit<T,unknown>):Promise<T[]> {
  const results:T[]=[];
  for(const [index,value] of values.entries())if(await visit(value,index))results.push(value);
  return results;
}
export async function asyncEvery<T>(values:readonly T[],visit:Visit<T,unknown>):Promise<boolean> {
  for(const [index,value] of values.entries())if(!await visit(value,index))return false;
  return true;
}
export async function asyncSome<T>(values:readonly T[],visit:Visit<T,unknown>):Promise<boolean> {
  for(const [index,value] of values.entries())if(await visit(value,index))return true;
  return false;
}
export async function asyncFind<T>(values:readonly T[],visit:Visit<T,unknown>):Promise<T|undefined> {
  for(const [index,value] of values.entries())if(await visit(value,index))return value;
}
