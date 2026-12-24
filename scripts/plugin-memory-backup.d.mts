import type {BuildInstance,BuildPackageRecord} from '../apps/server/src/plugins/plugin-control-store.js';
export function safePluginBackupPath(name:string):boolean;
export function packageFiles(root:string,builds:BuildInstance[],verify:(root:string,build:BuildPackageRecord)=>void):Promise<string[]>;
