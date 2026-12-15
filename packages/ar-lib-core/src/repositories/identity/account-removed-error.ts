/**
 * The account was removed (its deletion was accepted): a write for it is refused. Kept apart
 * from canonical-identity.ts, without imports, so low-level modules (the K3 guard used by
 * db/group-input-mutations.ts) can extend it without pulling the identity repository graph.
 */
export class CanonicalAccountRemovedError extends Error {
  constructor() {
    super('canonical_account_removed');
    this.name = 'CanonicalAccountRemovedError';
  }
}
