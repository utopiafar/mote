export type CheckedBackup={directory:string;names:string[];checksums:Record<string,string>;vector:boolean};
export function createBackup(data:string,output:string,databaseUrl?:string):Promise<void>;
export function restoreBackup(data:string,backup:string,databaseUrl?:string,volume?:boolean):Promise<void>;
export function prepareBackupRestore(backup:string,parent:string):Promise<{stage:string;checked:CheckedBackup}>;
export function verifiedBackup(backup:string):Promise<CheckedBackup>;
export function publishRestore(stage:string,target:string,external?:string):Promise<void>;
