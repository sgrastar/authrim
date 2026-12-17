/**
 * Capability proof for Durable Object semantics added in a rolling deployment: a new method or
 * semantic counts as present only when the response proves it through a versioned field that
 * previous code cannot return. Unsupported keeps the work pending or falls back to the legacy
 * behaviour; a transport or storage failure keeps it pending or answers 503. Neither is success,
 * and nothing is cached across requests.
 */

export type DoCallFailureClass = 'unsupported' | 'failure';

/**
 * The runtime's error for an RPC method the deployed class lacks (workerd:
 * `The RPC receiver does not implement the method "<name>".`).
 */
const METHOD_NOT_IMPLEMENTED = /^The RPC receiver does not implement the method "[^"]*"\.?$/u;

export function isDoMethodNotImplementedError(error: unknown): boolean {
  return error instanceof Error && METHOD_NOT_IMPLEMENTED.test(error.message);
}

/** 'unsupported' for a method the deployed object lacks; every other error is a 'failure'. */
export function classifyDoCallFailure(error: unknown): DoCallFailureClass {
  return isDoMethodNotImplementedError(error) ? 'unsupported' : 'failure';
}

/**
 * Whether a response proves a versioned semantic: `field` is present with exactly `version`.
 * A response without it comes from code that predates the semantic (unsupported).
 */
export function provesDoCapability(
  response: unknown,
  field: string,
  version: string | number
): boolean {
  return (
    response !== null &&
    typeof response === 'object' &&
    Object.prototype.hasOwnProperty.call(response, field) &&
    (response as Record<string, unknown>)[field] === version
  );
}
