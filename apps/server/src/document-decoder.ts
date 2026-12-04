import {DOCUMENT_MIME_TYPES,decodeDocument,documentChunks,type DecodedDocument,type DocumentLibraries,type DocumentLocation} from './document-decoder-core.mjs';
import {dirname,join,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
export {DOCUMENT_MIME_TYPES,decodeDocument,documentChunks};
export type {DecodedDocument,DocumentLibraries,DocumentLocation};
export const pdfOptions={standardFontDataUrl:join(dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json'))),'standard_fonts')+sep};
export async function pdfLibrary(){const pdf=await import('pdfjs-dist/legacy/build/pdf.mjs');pdf.GlobalWorkerOptions.workerSrc=import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');return pdf;}
export function decodeOriginal(bytes:Buffer,mime:string){return decodeDocument(bytes,mime,{
 pdf:pdfLibrary,docx:()=>import('mammoth'),xlsx:()=>import('exceljs'),pdfOptions,
});}
