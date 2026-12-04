/**
 * RAR validation — exact-output pinning tests (mutation-testing driven).
 *
 * Every rejection is asserted as a whole error object (index / type / code / message / field),
 * and every pass-through / sanitize path is asserted by exact shape.
 */

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_RAR_VALIDATION_OPTIONS,
  validateAuthorizationDetails,
  parseAuthorizationDetails,
  stringifyAuthorizationDetails,
  hasAuthorizationDetailsType,
  getAuthorizationDetailsByType,
} from '../utils/rar-validation';
import type { AuthorizationDetails } from '../types/rar';

const agent = (extra: Record<string, unknown> = {}) => ({
  type: 'ai_agent_action',
  agent_id: 'agent-1',
  capabilities: ['read'],
  ...extra,
});
const payment = (extra: Record<string, unknown> = {}) => ({
  type: 'payment_initiation',
  instructedAmount: { currency: 'EUR', amount: '123.50' },
  creditorAccount: { iban: 'DE02' },
  ...extra,
});

const errorsOf = (input: unknown, options = {}) =>
  validateAuthorizationDetails(input, options).errors;

describe('defaults', () => {
  it('pins the default options', () => {
    expect(DEFAULT_RAR_VALIDATION_OPTIONS).toEqual({
      maxSize: 16384,
      maxEntries: 10,
      allowedTypes: [],
      deniedTypes: [],
      validateTypeSpecific: true,
      sanitize: false,
    });
  });
});

describe('top-level structure', () => {
  it('applies maxSize to an already-parsed array as well', () => {
    const entries = [{ type: 'custom', note: 'x'.repeat(50) }];
    const size = JSON.stringify(entries).length;
    const over = validateAuthorizationDetails(entries, { maxSize: size - 1 });
    expect(over.valid).toBe(false);
    expect(over.errors).toEqual([
      {
        index: -1,
        code: 'size_exceeded',
        message: `authorization_details exceeds maximum size of ${size - 1} bytes`,
      },
    ]);
    expect(validateAuthorizationDetails(entries, { maxSize: size }).valid).toBe(true);
  });

  it('counts UTF-8 bytes against maxSize, for strings and parsed values alike', () => {
    const entries = [{ type: 'custom', note: 'あ'.repeat(10) }];
    const json = JSON.stringify(entries);
    const bytes = new TextEncoder().encode(json).byteLength;
    expect(bytes).toBeGreaterThan(json.length);
    for (const input of [json, entries]) {
      expect(validateAuthorizationDetails(input, { maxSize: bytes }).valid).toBe(true);
      expect(validateAuthorizationDetails(input, { maxSize: bytes - 1 }).errors[0]?.code).toBe(
        'size_exceeded'
      );
    }
  });

  it('returns the entries themselves as sanitized when nothing is sanitized', () => {
    const entries = [{ type: 'custom', note: 'kept as is' }];
    const result = validateAuthorizationDetails(entries);
    expect(result.valid).toBe(true);
    expect(result.sanitized).toEqual(entries);
  });

  it('rejects a parsed value that cannot be serialised', () => {
    const circular: Record<string, unknown> = { type: 'custom' };
    circular.self = circular;
    const result = validateAuthorizationDetails([circular]);
    expect(result.valid).toBe(false);
    const expected = [
      {
        index: -1,
        code: 'invalid_json',
        message: 'authorization_details is not valid JSON',
      },
    ];
    expect(result.errors).toEqual(expected);
    expect(validateAuthorizationDetails(undefined).errors).toEqual(expected);
    expect(validateAuthorizationDetails(10n).errors).toEqual(expected);
  });

  it('rejects a string larger than maxSize but accepts one exactly at maxSize', () => {
    const over = validateAuthorizationDetails('x'.repeat(11), { maxSize: 10 });
    expect(over).toEqual({
      valid: false,
      errors: [
        {
          index: -1,
          code: 'size_exceeded',
          message: 'authorization_details exceeds maximum size of 10 bytes',
        },
      ],
    });
    const atLimit = '[{"type":"a"}]';
    const ok = validateAuthorizationDetails(atLimit, { maxSize: atLimit.length });
    expect(ok.valid).toBe(true);
  });

  it('rejects invalid JSON', () => {
    expect(validateAuthorizationDetails('{nope')).toEqual({
      valid: false,
      errors: [
        { index: -1, code: 'invalid_json', message: 'authorization_details is not valid JSON' },
      ],
    });
  });

  it('rejects non-array input (object and primitive)', () => {
    const expected = {
      valid: false,
      errors: [
        { index: -1, code: 'not_array', message: 'authorization_details must be a JSON array' },
      ],
    };
    expect(validateAuthorizationDetails({ type: 'a' })).toEqual(expected);
    expect(validateAuthorizationDetails('{"type":"a"}')).toEqual(expected);
    expect(validateAuthorizationDetails(5)).toEqual(expected);
  });

  it('rejects an empty array', () => {
    expect(validateAuthorizationDetails([])).toEqual({
      valid: false,
      errors: [
        {
          index: -1,
          code: 'empty_array',
          message: 'authorization_details array must not be empty',
        },
      ],
    });
  });

  it('enforces maxEntries (exactly at the limit passes, one over fails)', () => {
    const entries = (n: number) => Array.from({ length: n }, () => ({ type: 'x' }));
    expect(validateAuthorizationDetails(entries(3), { maxEntries: 3 }).valid).toBe(true);
    expect(validateAuthorizationDetails(entries(4), { maxEntries: 3 })).toEqual({
      valid: false,
      errors: [
        {
          index: -1,
          code: 'size_exceeded',
          message: 'authorization_details has too many entries (max: 3)',
        },
      ],
    });
    expect(validateAuthorizationDetails(entries(10)).valid).toBe(true);
    expect(validateAuthorizationDetails(entries(11)).valid).toBe(false);
  });

  it('accepts an array that was already parsed', () => {
    const big = [{ type: 'x', blob: 'y'.repeat(100) }];
    expect(validateAuthorizationDetails(big).valid).toBe(true);
  });

  it('collects errors and warnings across entries with their indexes', () => {
    const result = validateAuthorizationDetails([
      { type: 'custom_a' },
      { type: 'custom_b', locations: 'bad' },
      { notype: true },
    ]);
    expect(result.valid).toBe(false);
    expect(result.sanitized).toBeUndefined();
    expect(result.errors.map((e) => [e.index, e.code])).toEqual([
      [1, 'invalid_field_type'],
      [2, 'missing_type'],
    ]);
    expect(result.warnings?.map((w) => w.index)).toEqual([0, 1]);
  });

  it('returns sanitized entries (and no warnings key value) when valid', () => {
    const result = validateAuthorizationDetails([agent(), payment()]);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toBeUndefined();
    expect(result.sanitized).toEqual([agent(), payment()]);
  });
});

describe('entry-level validation', () => {
  it.each([[null], [undefined], ['str'], [5], [[]], [[{ type: 'a' }]]])(
    'rejects non-object entry %j',
    (entry) => {
      expect(errorsOf([entry])).toEqual([
        {
          index: 0,
          code: 'validation_error',
          message: 'authorization_details entry must be an object',
        },
      ]);
    }
  );

  it('reports the entry index', () => {
    expect(errorsOf([{ type: 'x' }, 7])[0].index).toBe(1);
  });

  it.each([[{}], [{ type: '' }], [{ type: 0 }], [{ type: null }]])(
    'rejects missing/falsy type %j',
    (entry) => {
      expect(errorsOf([entry])).toEqual([
        {
          index: 0,
          code: 'missing_type',
          message: 'authorization_details entry must have a "type" field',
          field: 'type',
        },
      ]);
    }
  );

  it('rejects a non-string truthy type', () => {
    expect(errorsOf([{ type: 5 }])).toEqual([
      {
        index: 0,
        code: 'invalid_type',
        message: '"type" field must be a string',
        field: 'type',
      },
    ]);
  });

  it('applies deniedTypes before allowedTypes', () => {
    expect(errorsOf([{ type: 'x' }], { deniedTypes: ['x'], allowedTypes: ['x'] })).toEqual([
      {
        index: 0,
        type: 'x',
        code: 'type_not_allowed',
        message: 'authorization_details type "x" is not allowed',
      },
    ]);
    expect(errorsOf([{ type: 'y' }], { deniedTypes: ['x'] })).toEqual([]);
  });

  it('rejects types outside a non-empty allowedTypes list', () => {
    expect(errorsOf([{ type: 'y' }], { allowedTypes: ['x'] })).toEqual([
      {
        index: 0,
        type: 'y',
        code: 'type_not_allowed',
        message: 'authorization_details type "y" is not in the allowed list',
      },
    ]);
    expect(errorsOf([{ type: 'x' }], { allowedTypes: ['x'] })).toEqual([]);
  });

  it('skips type-specific validation when validateTypeSpecific is false', () => {
    const entry = { type: 'ai_agent_action' };
    const result = validateAuthorizationDetails([entry], { validateTypeSpecific: false });
    expect(result).toEqual({
      valid: true,
      errors: [],
      warnings: undefined,
      sanitized: [entry],
    });
  });

  it('does not apply sanitize when validateTypeSpecific is false', () => {
    const entry = agent({ extra: 1 });
    const result = validateAuthorizationDetails([entry], {
      validateTypeSpecific: false,
      sanitize: true,
    });
    expect(result.sanitized).toEqual([entry]);
  });
});

describe('ai_agent_action', () => {
  const base = { index: 0, type: 'ai_agent_action' };

  it('requires agent_id and capabilities', () => {
    expect(errorsOf([{ type: 'ai_agent_action' }])).toEqual([
      {
        ...base,
        code: 'missing_required_field',
        message: 'ai_agent_action requires "agent_id" field',
        field: 'agent_id',
      },
      {
        ...base,
        code: 'missing_required_field',
        message: 'ai_agent_action requires "capabilities" field',
        field: 'capabilities',
      },
    ]);
  });

  it('rejects a non-string agent_id', () => {
    expect(errorsOf([agent({ agent_id: 5 })])).toEqual([
      {
        ...base,
        code: 'invalid_field_type',
        message: '"agent_id" must be a string',
        field: 'agent_id',
      },
    ]);
  });

  it('treats an empty agent_id as missing', () => {
    expect(errorsOf([agent({ agent_id: '' })])[0].code).toBe('missing_required_field');
  });

  it('enforces the 256 character agent_id limit', () => {
    expect(errorsOf([agent({ agent_id: 'a'.repeat(256) })])).toEqual([]);
    expect(errorsOf([agent({ agent_id: 'a'.repeat(257) })])).toEqual([
      {
        ...base,
        code: 'invalid_field_value',
        message: '"agent_id" exceeds maximum length of 256 characters',
        field: 'agent_id',
      },
    ]);
  });

  it('validates capabilities shape', () => {
    expect(errorsOf([agent({ capabilities: 'read' })])).toEqual([
      {
        ...base,
        code: 'invalid_field_type',
        message: '"capabilities" must be an array',
        field: 'capabilities',
      },
    ]);
    expect(errorsOf([agent({ capabilities: [] })])).toEqual([
      {
        ...base,
        code: 'invalid_field_value',
        message: '"capabilities" array cannot be empty',
        field: 'capabilities',
      },
    ]);
    expect(errorsOf([agent({ capabilities: ['ok', 5, ''] })])).toEqual([
      {
        ...base,
        code: 'invalid_field_type',
        message: 'capabilities[1] must be a string',
        field: 'capabilities[1]',
      },
      {
        ...base,
        code: 'invalid_field_value',
        message: 'capabilities[2] cannot be empty',
        field: 'capabilities[2]',
      },
    ]);
  });

  it('validates session_context', () => {
    const bad = {
      ...base,
      code: 'invalid_field_type',
      message: '"session_context" must be an object',
      field: 'session_context',
    };
    expect(errorsOf([agent({ session_context: 'x' })])).toEqual([bad]);
    expect(errorsOf([agent({ session_context: null })])).toEqual([bad]);
    expect(errorsOf([agent({ session_context: { a: 1 } })])).toEqual([]);
  });

  it('validates tools', () => {
    expect(errorsOf([agent({ tools: 'x' })])).toEqual([
      {
        ...base,
        code: 'invalid_field_type',
        message: '"tools" must be an object',
        field: 'tools',
      },
    ]);
    expect(errorsOf([agent({ tools: null })])[0].field).toBe('tools');
    expect(errorsOf([agent({ tools: { allowed: 'a', denied: 'b' } })])).toEqual([
      {
        ...base,
        code: 'invalid_field_type',
        message: '"tools.allowed" must be an array',
        field: 'tools.allowed',
      },
      {
        ...base,
        code: 'invalid_field_type',
        message: '"tools.denied" must be an array',
        field: 'tools.denied',
      },
    ]);
    expect(errorsOf([agent({ tools: { allowed: ['a'], denied: [] } })])).toEqual([]);
    expect(errorsOf([agent({ tools: {} })])).toEqual([]);
  });

  it('validates expires_at', () => {
    expect(errorsOf([agent({ expires_at: 123 })])).toEqual([
      {
        ...base,
        code: 'invalid_field_type',
        message: '"expires_at" must be a string (ISO 8601 format)',
        field: 'expires_at',
      },
    ]);
    expect(errorsOf([agent({ expires_at: 'not-a-date' })])).toEqual([
      {
        ...base,
        code: 'invalid_field_value',
        message: '"expires_at" must be a valid ISO 8601 date',
        field: 'expires_at',
      },
    ]);
    expect(errorsOf([agent({ expires_at: '2030-01-01T00:00:00Z' })])).toEqual([]);
  });

  it('returns only errors (no sanitized) when invalid', () => {
    const result = validateAuthorizationDetails([agent({ agent_id: 5 })], { sanitize: true });
    expect(result.valid).toBe(false);
    expect(result.sanitized).toBeUndefined();
  });

  it('passes the entry through unchanged without sanitize', () => {
    const entry = agent({ unknown_field: 1 });
    expect(validateAuthorizationDetails([entry]).sanitized).toEqual([entry]);
  });

  it('sanitize keeps defined fields and strips unknown ones', () => {
    const entry = agent({
      unknown_field: 1,
      session_context: { s: 1 },
      tools: { allowed: ['a'] },
      expires_at: '2030-01-01T00:00:00Z',
      scope_restrictions: ['r'],
      locations: ['l'],
      actions: ['act'],
      datatypes: ['d'],
      identifier: 'id',
      privileges: ['p'],
    });
    expect(validateAuthorizationDetails([entry], { sanitize: true }).sanitized).toEqual([
      {
        type: 'ai_agent_action',
        agent_id: 'agent-1',
        capabilities: ['read'],
        session_context: { s: 1 },
        tools: { allowed: ['a'] },
        expires_at: '2030-01-01T00:00:00Z',
        scope_restrictions: ['r'],
        locations: ['l'],
        actions: ['act'],
        datatypes: ['d'],
        identifier: 'id',
        privileges: ['p'],
      },
    ]);
  });

  it('sanitize omits optional fields that are absent', () => {
    const result = validateAuthorizationDetails([agent({ unknown_field: 1 })], {
      sanitize: true,
    });
    const out = (result.sanitized as Record<string, unknown>[])[0];
    expect(Object.keys(out).sort()).toEqual(['agent_id', 'capabilities', 'type']);
  });
});

describe('payment_initiation', () => {
  const base = { index: 0, type: 'payment_initiation' };

  it('requires instructedAmount and creditorAccount', () => {
    expect(errorsOf([{ type: 'payment_initiation' }])).toEqual([
      {
        ...base,
        code: 'missing_required_field',
        message: 'payment_initiation requires "instructedAmount" field',
        field: 'instructedAmount',
      },
      {
        ...base,
        code: 'missing_required_field',
        message: 'payment_initiation requires "creditorAccount" field',
        field: 'creditorAccount',
      },
    ]);
  });

  it('requires object types for both', () => {
    expect(errorsOf([payment({ instructedAmount: 'x', creditorAccount: 'y' })])).toEqual([
      {
        ...base,
        code: 'invalid_field_type',
        message: '"instructedAmount" must be an object',
        field: 'instructedAmount',
      },
      {
        ...base,
        code: 'invalid_field_type',
        message: '"creditorAccount" must be an object',
        field: 'creditorAccount',
      },
    ]);
  });

  it('validates currency (3-letter string)', () => {
    const bad = {
      ...base,
      code: 'invalid_field_value',
      message: '"instructedAmount.currency" must be a 3-letter ISO 4217 code',
      field: 'instructedAmount.currency',
    };
    const withCurrency = (currency: unknown) =>
      errorsOf([payment({ instructedAmount: { currency, amount: '1' } })]);
    expect(withCurrency('EU')).toEqual([bad]);
    expect(withCurrency('EURO')).toEqual([bad]);
    expect(withCurrency(978)).toEqual([bad]);
    expect(withCurrency('EUR')).toEqual([]);
  });

  it('validates amount (decimal string with up to two decimals)', () => {
    const bad = {
      ...base,
      code: 'invalid_field_value',
      message: '"instructedAmount.amount" must be a decimal string',
      field: 'instructedAmount.amount',
    };
    const withAmount = (amount: unknown) =>
      errorsOf([payment({ instructedAmount: { currency: 'EUR', amount } })]);
    for (const invalid of [12, '', 'abc', '1.', '.5', '1.234', '-1', '1,5', ' 1', '1 ', 'x1']) {
      expect(withAmount(invalid)).toEqual([bad]);
    }
    for (const valid of ['0', '10', '10.5', '10.55']) {
      expect(withAmount(valid)).toEqual([]);
    }
  });

  it('reports both currency and amount errors together', () => {
    expect(errorsOf([payment({ instructedAmount: {} })]).map((e) => e.field)).toEqual([
      'instructedAmount.currency',
      'instructedAmount.amount',
    ]);
  });

  it('requires iban or bban on the creditor account', () => {
    expect(errorsOf([payment({ creditorAccount: {} })])).toEqual([
      {
        ...base,
        code: 'invalid_field_value',
        message: '"creditorAccount" must have either "iban" or "bban"',
        field: 'creditorAccount',
      },
    ]);
    expect(errorsOf([payment({ creditorAccount: { bban: 'B' } })])).toEqual([]);
    expect(errorsOf([payment({ creditorAccount: { iban: 'I' } })])).toEqual([]);
  });

  it('sanitize keeps defined fields and strips unknown ones', () => {
    const entry = payment({
      unknown_field: 1,
      creditorName: 'Name',
      remittanceInformationUnstructured: 'Ref',
      locations: ['l'],
      actions: ['a'],
      datatypes: ['d'],
      identifier: 'id',
      privileges: ['p'],
    });
    expect(validateAuthorizationDetails([entry], { sanitize: true }).sanitized).toEqual([
      {
        type: 'payment_initiation',
        instructedAmount: { currency: 'EUR', amount: '123.50' },
        creditorAccount: { iban: 'DE02' },
        creditorName: 'Name',
        remittanceInformationUnstructured: 'Ref',
        locations: ['l'],
        actions: ['a'],
        datatypes: ['d'],
        identifier: 'id',
        privileges: ['p'],
      },
    ]);
  });

  it('sanitize omits absent optional fields; non-sanitize passes through', () => {
    const entry = payment({ unknown_field: 1 });
    const sanitized = validateAuthorizationDetails([entry], { sanitize: true }).sanitized as Record<
      string,
      unknown
    >[];
    expect(Object.keys(sanitized[0]).sort()).toEqual([
      'creditorAccount',
      'instructedAmount',
      'type',
    ]);
    expect(validateAuthorizationDetails([entry]).sanitized).toEqual([entry]);
  });
});

describe('account_information', () => {
  const base = { index: 0, type: 'account_information' };
  const info = (extra: Record<string, unknown> = {}) => ({
    type: 'account_information',
    actions: ['read'],
    ...extra,
  });

  it('requires a non-empty actions array of read/write', () => {
    expect(errorsOf([{ type: 'account_information' }])).toEqual([
      {
        ...base,
        code: 'missing_required_field',
        message: 'account_information requires "actions" field',
        field: 'actions',
      },
    ]);
    expect(errorsOf([info({ actions: 'read' })])).toEqual([
      {
        ...base,
        code: 'invalid_field_type',
        message: '"actions" must be an array',
        field: 'actions',
      },
    ]);
    expect(errorsOf([info({ actions: [] })])).toEqual([
      {
        ...base,
        code: 'invalid_field_value',
        message: '"actions" array cannot be empty',
        field: 'actions',
      },
    ]);
    expect(errorsOf([info({ actions: ['read', 'delete', 'x'] })])).toEqual([
      {
        ...base,
        code: 'invalid_field_value',
        message: 'Invalid action: "delete". Must be one of: read, write',
        field: 'actions',
      },
      {
        ...base,
        code: 'invalid_field_value',
        message: 'Invalid action: "x". Must be one of: read, write',
        field: 'actions',
      },
    ]);
    expect(errorsOf([info({ actions: ['read', 'write'] })])).toEqual([]);
  });

  it('sanitize keeps defined fields and strips unknown ones', () => {
    const entry = info({
      unknown_field: 1,
      datatypes: ['balances'],
      locations: ['l'],
      identifier: 'id',
      privileges: ['p'],
    });
    expect(validateAuthorizationDetails([entry], { sanitize: true }).sanitized).toEqual([
      {
        type: 'account_information',
        actions: ['read'],
        datatypes: ['balances'],
        locations: ['l'],
        identifier: 'id',
        privileges: ['p'],
      },
    ]);
    const bare = validateAuthorizationDetails([info({ unknown_field: 1 })], { sanitize: true })
      .sanitized as Record<string, unknown>[];
    expect(Object.keys(bare[0]).sort()).toEqual(['actions', 'type']);
  });

  it('passes the entry through unchanged without sanitize', () => {
    const entry = info({ unknown_field: 1 });
    expect(validateAuthorizationDetails([entry]).sanitized).toEqual([entry]);
  });
});

describe('unknown types', () => {
  const base = { index: 0, type: 'custom' };

  it('passes through with a warning', () => {
    const entry = { type: 'custom', any: 'thing' };
    expect(validateAuthorizationDetails([entry])).toEqual({
      valid: true,
      errors: [],
      warnings: [
        {
          index: 0,
          type: 'custom',
          code: 'validation_error',
          message:
            'Unknown authorization_details type: "custom". Passing through without type-specific validation.',
        },
      ],
      sanitized: [entry],
    });
  });

  it('keeps the entry as-is even with sanitize', () => {
    const entry = { type: 'custom', any: 'thing' };
    expect(validateAuthorizationDetails([entry], { sanitize: true }).sanitized).toEqual([entry]);
  });

  it('validates the standard base fields', () => {
    const result = validateAuthorizationDetails([
      {
        type: 'custom',
        locations: 'l',
        actions: 'a',
        datatypes: 'd',
        privileges: 'p',
        identifier: 5,
      },
    ]);
    expect(result.errors).toEqual([
      {
        ...base,
        code: 'invalid_field_type',
        message: '"locations" must be an array',
        field: 'locations',
      },
      {
        ...base,
        code: 'invalid_field_type',
        message: '"actions" must be an array',
        field: 'actions',
      },
      {
        ...base,
        code: 'invalid_field_type',
        message: '"datatypes" must be an array',
        field: 'datatypes',
      },
      {
        ...base,
        code: 'invalid_field_type',
        message: '"privileges" must be an array',
        field: 'privileges',
      },
      {
        ...base,
        code: 'invalid_field_type',
        message: '"identifier" must be a string',
        field: 'identifier',
      },
    ]);
    // warnings are still reported alongside errors
    expect(result.warnings).toHaveLength(1);
  });

  it('accepts well-typed base fields', () => {
    const result = validateAuthorizationDetails([
      {
        type: 'custom',
        locations: [],
        actions: [],
        datatypes: [],
        privileges: [],
        identifier: 'id',
      },
    ]);
    expect(result.valid).toBe(true);
  });
});

describe('helper functions', () => {
  it('parseAuthorizationDetails returns the entries or null', () => {
    expect(parseAuthorizationDetails('[{"type":"custom"}]')).toEqual([{ type: 'custom' }]);
    expect(parseAuthorizationDetails('not json')).toBeNull();
    expect(parseAuthorizationDetails('[]')).toBeNull();
  });

  it('stringifyAuthorizationDetails round-trips', () => {
    const details = [{ type: 'a', actions: ['x'] }] as AuthorizationDetails[];
    expect(stringifyAuthorizationDetails(details)).toBe('[{"type":"a","actions":["x"]}]');
  });

  it('hasAuthorizationDetailsType / getAuthorizationDetailsByType filter by type', () => {
    const details = [
      { type: 'a' },
      { type: 'b' },
      { type: 'a', identifier: 'x' },
    ] as AuthorizationDetails[];
    expect(hasAuthorizationDetailsType(details, 'a')).toBe(true);
    expect(hasAuthorizationDetailsType(details, 'c')).toBe(false);
    expect(getAuthorizationDetailsByType(details, 'a')).toEqual([
      { type: 'a' },
      { type: 'a', identifier: 'x' },
    ]);
    expect(getAuthorizationDetailsByType(details, 'c')).toEqual([]);
  });
});
