import { decodeFlatPage } from './flat-page.js';
import { safeParquetHeader } from './read-safety.js';
import type { LogArchivePhysicalProfile } from './physical-schema.js';
import type { SafeParquetFile } from './read-buffer.js';
import { LOG_ARCHIVE_EQUALS_FIELDS, type LogArchiveEquals } from './schema.js';
import { IcebergBudgetError } from './types.js';

/** One dictionary page is read at most this large; a bigger one is not worth the bytes. */
export const DICTIONARY_PAGE_MAX_BYTES = 256 * 1024;
/** Entries a single dictionary page may hold before it is left alone. */
export const DICTIONARY_MAX_ENTRIES = 32 * 1024;
/** All the dictionary bytes one read may fetch across every file. */
export const DICTIONARY_REQUEST_MAX_BYTES = 2 * 1024 * 1024;
/** Time all dictionary checks of one read may take; the first overrun stops them (reads go on). */
export const DICTIONARY_TOTAL_MS = 2000;

/** What a dictionary check may still spend; shared by every file of one read. */
export interface DictionaryBudget {
  bytesLeft: number;
  /** Files whose footer a check may still open (each opening is a request of its own). */
  filesLeft: number;
}
/** Files one read may open for a dictionary check. */
export const DICTIONARY_REQUEST_MAX_FILES = 32;

const DATA_PAGES = new Set(['DATA_PAGE', 'DATA_PAGE_V2']);
const DICTIONARY_ENCODINGS = new Set(['RLE_DICTIONARY', 'PLAIN_DICTIONARY']);

/**
 * True only when every row group of the file is proven to hold no row that matches `equals`.
 *
 * A column chunk that is dictionary-encoded on every data page can only contain values listed in
 * its dictionary, so a dictionary with none of the wanted values proves the row group has no
 * matching row (a row must match every field, so one field is enough). The proof never depends on
 * a manifest statistic. Anything unusual (no `encoding_stats`, a PLAIN fallback page, an oversized
 * dictionary, an exhausted budget, a malformed page) means "not proven": the caller reads the file
 * normally, so this can only save work. It reads a dictionary page at most, never row data.
 */
export async function dictionaryExcludesFile(options: {
  file: SafeParquetFile;
  profile: LogArchivePhysicalProfile;
  equals: LogArchiveEquals;
  budget: DictionaryBudget;
}): Promise<boolean> {
  const { file, profile, equals, budget } = options;
  const fields = LOG_ARCHIVE_EQUALS_FIELDS.filter((field) => equals[field]?.length);
  if (!fields.length) return false;
  for (const group of file.metadata.row_groups) {
    if (Number(group.num_rows) === 0) continue;
    let proven = false;
    for (const field of fields) {
      const wanted = equals[field] ?? [];
      const physical = file.metadata.schema.find(
        (element) => element.field_id === profile.fieldIds[field]
      );
      const chunk = physical
        ? group.columns.find(
            (column) => column.meta_data?.path_in_schema.join('.') === physical.name
          )
        : undefined;
      const meta = chunk?.meta_data;
      if (!physical || !meta || physical.type !== 'BYTE_ARRAY') continue;
      const stats = meta.encoding_stats;
      if (
        // The stats must show a dictionary page and at least one data page, all dictionary-coded.
        !stats?.some((item) => item.page_type === 'DICTIONARY_PAGE') ||
        !stats.some((item) => DATA_PAGES.has(item.page_type)) ||
        stats.some(
          (item) => DATA_PAGES.has(item.page_type) && !DICTIONARY_ENCODINGS.has(item.encoding)
        ) ||
        meta.dictionary_page_offset === undefined ||
        meta.dictionary_page_offset === null
      )
        continue;
      const start = Number(meta.dictionary_page_offset);
      const dataStart = Number(meta.data_page_offset);
      const length = dataStart - start;
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(length) ||
        start < 4 ||
        length <= 0 ||
        length > DICTIONARY_PAGE_MAX_BYTES ||
        dataStart > file.footerStart
      )
        continue;
      if (length > budget.bytesLeft) throw new DictionaryBudgetExhausted();
      budget.bytesLeft -= length;
      file.check();
      const bytes = await file.readRange(start, dataStart);
      const { header, headerBytes } = safeParquetHeader(bytes);
      const entries = header.dictionary_page_header?.num_values;
      if (
        header.type !== 'DICTIONARY_PAGE' ||
        entries === undefined ||
        entries > DICTIONARY_MAX_ENTRIES ||
        headerBytes + header.compressed_page_size > bytes.byteLength
      )
        continue;
      const page = bytes.subarray(0, headerBytes + header.compressed_page_size);
      const column = { type: meta.type, optional: physical.repetition_type === 'OPTIONAL' };
      file.validatePage(page, entries, meta.codec, column);
      const decoded = decodeFlatPage({
        page,
        codec: meta.codec,
        column,
        rowStart: 0,
        rowEnd: 0,
        reserve: () => undefined,
      }).dictionary;
      if (!decoded || decoded.length !== entries) continue;
      // A dictionary value of an unexpected kind cannot be compared: leave the group alone.
      if (decoded.some((value) => typeof value !== 'string')) continue;
      const present = decoded.some((value) => typeof value === 'string' && wanted.includes(value));
      if (!present) {
        proven = true;
        break;
      }
    }
    if (!proven) return false;
  }
  return true;
}

/** The request's dictionary allowance ran out: the check stops, reads carry on unfiltered. */
export class DictionaryBudgetExhausted extends IcebergBudgetError {
  constructor() {
    super('Archive dictionary budget exhausted');
  }
}
