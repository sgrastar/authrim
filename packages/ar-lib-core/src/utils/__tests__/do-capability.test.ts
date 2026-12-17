import { describe, expect, it } from 'vitest';
import {
  classifyDoCallFailure,
  isDoMethodNotImplementedError,
  provesDoCapability,
} from '../do-capability';

describe('classifyDoCallFailure', () => {
  it('treats the runtime "method not implemented" RPC error as unsupported', () => {
    // [A] The message the workerd runtime gives for an RPC method the deployed class lacks.
    for (const error of [
      new TypeError('The RPC receiver does not implement the method "authorityInfoRpc".'),
      new Error('The RPC receiver does not implement the method "settleRpc"'),
    ]) {
      expect(isDoMethodNotImplementedError(error)).toBe(true);
      expect(classifyDoCallFailure(error)).toBe('unsupported');
    }
  });

  it('treats everything else as a failure', () => {
    for (const error of [
      new Error('Network connection lost.'),
      new Error('The RPC receiver threw an exception: x'),
      new Error('prefix The RPC receiver does not implement the method "x".'),
      'The RPC receiver does not implement the method "x".',
      undefined,
    ]) {
      expect(classifyDoCallFailure(error)).toBe('failure');
    }
  });
});

describe('provesDoCapability', () => {
  it('requires the versioned field with exactly the version', () => {
    expect(provesDoCapability({ v: 1, outcome: 'revoked' }, 'v', 1)).toBe(true);
    expect(provesDoCapability({ semantics: 'max-expiry-v1' }, 'semantics', 'max-expiry-v1')).toBe(
      true
    );
    expect(provesDoCapability({ outcome: 'revoked' }, 'v', 1)).toBe(false);
    expect(provesDoCapability({ v: '1' }, 'v', 1)).toBe(false);
    expect(provesDoCapability({ v: 2 }, 'v', 1)).toBe(false);
    expect(provesDoCapability(true, 'v', 1)).toBe(false);
    expect(provesDoCapability(null, 'v', 1)).toBe(false);
  });
});
