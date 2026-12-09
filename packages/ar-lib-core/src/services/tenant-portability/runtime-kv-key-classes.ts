import { RUNTIME_KV_KEY_ROWS } from './runtime-kv-key-rows';

/**
 * What the runtime does with each key of the `SETTINGS` / `AUTHRIM_CONFIG` KV namespaces (and the
 * few other bindings the same code falls back to): setting, transient state, cache, job cursor or
 * setup-only. It is the dispatch table for a non-Cloudflare runtime's KV-shaped adapter.
 *
 * THIS TABLE NEVER GRANTS PERMISSION TO COPY OR REPLICATE. A row saying `P` (persistent setting)
 * does not make the key exportable. Whether a key may be captured and copied is decided only by
 * `legacy-kv-contract.ts` and `settings-key-ownership.ts` (and the per-key contracts below, which
 * describe what a capture would have to look like, not that one is allowed). A key that is not in
 * the table is `unknown`, and an adapter must refuse it.
 */

/** The KV bindings a runtime key can live in. `SETTINGS ?? AUTHRIM_CONFIG` style fallbacks use two. */
export type RuntimeKvBinding = 'SETTINGS' | 'AUTHRIM_CONFIG' | 'KV' | 'STATE_STORE';

/**
 * P: persistent setting (admin-set or restored; survives a switch). T: transient state with a TTL.
 * C: cache, rebuilt from its source. J: periodic-job cursor or progress. S: initial setup only.
 */
export type RuntimeKvClass = 'P' | 'T' | 'C' | 'J' | 'S';

/**
 * Which binding the reading code really reads. `binding_absent` is `a ?? b` on the binding: `b` is
 * used only when `a` is not bound at all, never because the key is missing in `a`. A runtime that
 * passes both bindings (AWS does) therefore always reads `primary`.
 * `tenant_document_absent` is the one key-level fallback: `getTenantSettingsDocument` reads the
 * `AUTHRIM_CONFIG` copy only when `SETTINGS` holds no tenant document.
 */
export interface RuntimeKvReadRule {
  primary: RuntimeKvBinding;
  fallback?: RuntimeKvBinding;
  fallbackWhen?: 'binding_absent' | 'tenant_document_absent';
  /** Where the reading code is, for review. */
  reader: string;
}

/** For a key that can hold a value in two bindings. The defaults mirror the existing reads. */
export interface RuntimeKvConflictRule {
  /** Wins when both hold a value. */
  canonical: RuntimeKvBinding;
  /** When the other binding's value is read at all. */
  copyReadWhen: 'binding_absent' | 'canonical_document_absent';
  /** The canonical side has no value (binding present). */
  onCanonicalMissing: 'treat_as_absent' | 'read_copy';
  /** The canonical side cannot be read. A stale copy never replaces it. */
  onCanonicalUnreadable: 'fail_closed' | 'treat_as_absent';
  /** Every production reader of the key resolves it the same way (see `aliasable`). */
  readersAgree: boolean;
}

/**
 * A legacy key whose value is superseded by a field of a settings document under another key (a
 * different binding and shape). Not a same-key conflict: the two keys are read in order.
 */
export interface RuntimeKvCrossKeyRule {
  /** The canonical document's key pattern. */
  canonicalKey: string;
  canonicalBinding: RuntimeKvBinding;
  /** The field of the canonical document that holds the value the legacy key held. */
  documentField: string;
  /** The legacy key is read only while the canonical document does not exist. */
  legacyReadWhen: 'canonical_document_absent';
  /** A document that exists without the field means no value; the legacy key is then ignored. */
  documentWithoutField: 'no_value';
  onCanonicalUnreadable: 'fail_closed';
}

export type RuntimeKvKeyRow = Readonly<{
  id: string;
  /** `{t}` tenant, `{c}` client, `{category}`, `{env}`, `{id}` one segment; `{rest}` anything. */
  pattern: string;
  /** Where values of this key may exist. */
  bindings: readonly RuntimeKvBinding[];
  runtimeClass: RuntimeKvClass;
  read: RuntimeKvReadRule;
  /** Present when `bindings` has two entries. */
  conflict?: RuntimeKvConflictRule;
  /** Present on a legacy key that a settings document supersedes (a different key). */
  crossKey?: RuntimeKvCrossKeyRule;
  /**
   * An adapter may answer every listed binding name from one value. True only where the rule above
   * resolves to exactly one value for every reader; a single-binding row is trivially so.
   */
  aliasable: boolean;
  /** Reviewed by `legacy-kv-contract.ts` (L), `settings-key-ownership.ts` (O), both or neither. */
  existing: 'L' | 'O' | 'L+O' | 'none';
  note?: string;
}>;

export type RuntimeKvClassification =
  | { kind: 'known'; runtimeClass: RuntimeKvClass; row: RuntimeKvKeyRow }
  | { kind: 'unknown' };

const SEGMENT: Record<string, string> = {
  '{t}': '[a-zA-Z0-9_-]{1,128}',
  '{c}': '[a-zA-Z0-9_-]{1,128}',
  '{category}': '[a-zA-Z0-9_-]{1,128}',
  '{env}': '[^:]{1,64}',
  '{id}': '[^:]{1,512}',
  '{kind}': '(?:audit|residency)',
  '{rest}': '.{1,512}',
};

function compile(pattern: string): RegExp {
  const source = pattern
    .split(/(\{[a-z]+\})/)
    .map((part) => (part in SEGMENT ? SEGMENT[part] : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${source}$`);
}

const COMPILED = RUNTIME_KV_KEY_ROWS.map((entry) => ({
  entry,
  regex: compile(entry.pattern),
  specificity: runtimeKvPatternSpecificity(entry.pattern),
}));

/**
 * The reviewed class of one key in one binding, or `unknown`. A key found under a binding its row
 * does not list is unknown too (for example `flag:x` in SETTINGS). This is dispatch information
 * only; it says nothing about whether the key may be copied.
 */
export function classifyRuntimeKvKey(binding: string, key: string): RuntimeKvClassification {
  if (key.length === 0 || key.length > 512) return { kind: 'unknown' };
  // Decide the row first, across every binding, then check the binding: a key whose most specific
  // row does not live in this binding (`settings:tenant:t:saml` in AUTHRIM_CONFIG) is not rescued
  // by a more generic row.
  const best = matchingRuntimeKvRows(key)[0];
  if (!best || !(best.bindings as readonly string[]).includes(binding)) return { kind: 'unknown' };
  return { kind: 'known', runtimeClass: best.runtimeClass, row: best };
}

/**
 * The tenant id a key carries in its row's first `{t}` segment, or null when the row has none.
 * Uses the same segment definitions as classification, so a key that matched the row always
 * yields its tenant; a key that does not match the row is a caller error and throws.
 */
export function runtimeKvKeyTenantId(row: RuntimeKvKeyRow, key: string): string | null {
  let captured = false;
  const source = row.pattern
    .split(/(\{[a-z]+\})/)
    .map((part) => {
      if (part === '{t}' && !captured) {
        captured = true;
        return `(${SEGMENT[part]})`;
      }
      return part in SEGMENT ? SEGMENT[part] : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  const match = new RegExp(`^${source}$`).exec(key);
  if (!match) throw new Error('Runtime KV key does not match its row pattern');
  return captured ? match[1] : null;
}

/** Rows whose patterns match the key, most specific first. Equal specificity is a table error. */
export function matchingRuntimeKvRows(key: string): readonly RuntimeKvKeyRow[] {
  return COMPILED.filter(({ regex }) => regex.test(key))
    .sort((a, b) => b.specificity - a.specificity)
    .map(({ entry }) => entry);
}

/** Literal characters of the pattern: a longer fixed part is more specific than a placeholder. */
export function runtimeKvPatternSpecificity(pattern: string): number {
  return pattern.replace(/\{[a-z]+\}/g, '').length;
}

/**
 * The binding a runtime really reads for this row, given which bindings it passes in.
 * `a ?? b` means "b only when a is not bound": a runtime passing both always reads the primary.
 * Under `tenant_document_absent` a bound primary is read first; the fallback is used when the
 * primary is not bound, and otherwise only if the document is missing (content-dependent).
 */
export function effectiveReadBinding(
  rowToRead: RuntimeKvKeyRow,
  bound: ReadonlySet<RuntimeKvBinding>
): RuntimeKvBinding | null {
  const { primary, fallback, fallbackWhen } = rowToRead.read;
  if (bound.has(primary)) return primary;
  // Both fallback rules start from the binding being absent; `tenant_document_absent` also reads
  // the fallback when the primary holds no document, which depends on content (not decided here).
  if (fallback && fallbackWhen && bound.has(fallback)) return fallback;
  return null;
}

export { RUNTIME_KV_KEY_ROWS } from './runtime-kv-key-rows';
export * from './runtime-kv-persistent-contracts';
