/** Pure runtime constants and file-part math shared by Web shell routing,
 * library filtering, and intake sizing. Kept free of Zod schemas so cold-boot
 * shell bundles stay lean. */
export const sourceItemKinds = ['calendar', 'file', 'event', 'message', 'metric', 'memory'] as const;

export const collectedMaterialVersions: Readonly<Record<string, number>> = {
  'mote.browser-conversation': 1,
  'mote.capture-event': 1,
  'mote.screen-segment': 1,
  'mote.ui-page-object': 1,
  'mote.state-series': 1,
  'mote.notification': 2,
};

/** Owner-facing filters over existing original metadata; matches may overlap. */
export const libraryMaterialTypes = ['note', 'document', 'image', 'coding', 'transcript', 'email', 'calendar', 'reference'] as const;
export type LibraryMaterialType = typeof libraryMaterialTypes[number];

export const FILE_PART_BYTES = 4 * 1024 * 1024;
/** Exact JSON/JavaScript byte offsets, not a product storage quota. */
export const FILE_MAX_BYTES = Number.MAX_SAFE_INTEGER;
export const FILE_PART_RECEIPTS = 256;
export type FilePartReceipt = { part: number; hash: string; bytes: number };
export type FilePartPage = { parts: FilePartReceipt[]; nextPart?: number | null };

export function filePartCount(size: number) {
  if (!Number.isSafeInteger(size) || size < 0) throw Error('Invalid original byte count');
  return Math.ceil(size / FILE_PART_BYTES);
}

export function filePartSize(size: number, part: number) {
  const count = filePartCount(size), offset = part * FILE_PART_BYTES;
  if (!Number.isSafeInteger(part) || part < 0 || part >= count || !Number.isSafeInteger(offset)) throw Error('Invalid original part');
  return Math.min(FILE_PART_BYTES, size - offset);
}

/** A single bounded receipt page is retained while the consumer sends parts.
 * nextPart is the exclusive afterPart cursor for the next status request. */
export async function* filePartReceipts(
  initial: FilePartPage,
  read: (afterPart: number) => Promise<FilePartPage>,
  size: number,
): AsyncGenerator<FilePartReceipt> {
  filePartCount(size);
  let page = initial, after = -1;
  while (true) {
    if (!page || !Array.isArray(page.parts) || page.parts.length > FILE_PART_RECEIPTS) throw Error('Invalid upload receipt page');
    let previous = after;
    for (const part of page.parts) {
      if (!part || !Number.isSafeInteger(part.part) || part.part <= previous || !/^[a-f0-9]{64}$/.test(part.hash) || part.bytes !== filePartSize(size, part.part)) {
        throw Error('Invalid upload part receipt');
      }
      previous = part.part;
    }
    const next = page.nextPart ?? null;
    if (next !== null && (!page.parts.length || !Number.isSafeInteger(next) || next !== previous || next <= after)) {
      throw Error('Invalid upload receipt cursor');
    }
    for (const part of page.parts) yield part;
    if (next === null) return;
    page = await read(next);
    after = next;
  }
}
