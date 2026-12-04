import type { FileCoverage } from '@mote/shared';

export declare const DOCUMENT_MIME_TYPES: readonly [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
];
export type DocumentLocation = {
  pageNumber?: number;
  paragraphNumber?: number;
  endParagraphNumber?: number;
  sheetName?: string;
  rowNumber?: number;
  columnNumber?: number;
  endColumnNumber?: number;
  offset: number;
  length: number;
};
export type DecodedDocument = {
  text: string;
  parser: string;
  status: 'ready' | 'unsupported' | 'failed';
  coverage: 'full' | 'partial' | 'none';
  extraction?: FileCoverage;
  warnings: string[];
  pages?: { pageNumber: number; text: string }[];
  pageCount?: number;
  sheets?: { name: string; rows: { rowNumber: number; cells: { column: number; value: unknown }[] }[] }[];
};
export type DocumentLibraries = {
  pdf: () => Promise<any>;
  docx: () => Promise<any>;
  xlsx?: () => Promise<any>;
  pdfOptions?: Record<string, unknown>;
};
export declare function decodeDocument(
  bytes: Uint8Array,
  mime: string,
  libraries: DocumentLibraries,
  signal?: AbortSignal,
): Promise<DecodedDocument>;
export declare function documentChunks(
  document: DecodedDocument,
  maximum?: number,
): Generator<{ text: string; documentLocation: DocumentLocation }>;
