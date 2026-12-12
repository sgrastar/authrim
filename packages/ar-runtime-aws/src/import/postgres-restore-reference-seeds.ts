import { createHash } from 'node:crypto';
import type { Client } from 'pg';

/** Canonical Core PostgreSQL seed content, excluding installation-time timestamps. */
const referenceSeeds: Readonly<
  Record<string, { rows: number; sha256: string; tenantColumn?: string }>
> = {
  tenants: {
    rows: 1,
    sha256: '0ffb94a39e26d16adce2180314d68f7ae87de8ee1db40179131f979ffaaff03a',
    tenantColumn: 'id',
  },
  core_event_outbox: {
    rows: 1,
    sha256: '63788a323b3ef234b5a9848b59f673c085f5e12c47d5d82db6c76e8f6fcf6de6',
  },
  flows: {
    rows: 3,
    sha256: 'e737c2e1b7bcd03323286e96d43c43bbbd1fe4cc3f843cb9ee59e9fd13e8b5f1',
  },
  flow_versions: {
    rows: 3,
    sha256: '9ada84797794f4a932165c5c0becaff4a5ff3790ec81c05019bad51e6ee68cdd',
  },
  flow_assignments: {
    rows: 2,
    sha256: 'b7f37fcf32fe0c709884f705528c520fad9ccee10ef4c48f5feb13f156c7ec2b',
  },
  oidc_scopes: {
    rows: 4,
    sha256: '0a863d3641f5d7b5ee79a413651d9cd5ff69fe25094694cc97c0bf0388dc92a0',
  },
  screens: {
    rows: 4,
    sha256: 'a13c2cb2f4cffaeb15abdd2f3722127d018ceccdb545f11d0eb9ea6896528bb3',
  },
  consent_statements: {
    rows: 2,
    sha256: '9c701c32c504259536d8f2c84519f582a1067d30e4e1de62b3c98fce8e4ae6b5',
  },
  consent_statement_versions: {
    rows: 2,
    sha256: '089a90ba5ea7a4815634368a6be1e9029dcdabf4945bde1b6ecafdadf6e83aa0',
  },
  custom_claim_schemas: {
    rows: 8,
    sha256: '4825051e8ee940b6c5a4cd692d4ad0163f2879bf9fd15842f2dd231b0e156302',
  },
};

export function hasPostgresReferenceSeed(datasetId: string): boolean {
  return datasetId.startsWith('core.') && Object.hasOwn(referenceSeeds, datasetId.slice(5));
}

export async function verifyPostgresReferenceSeed(client: Client, table: string): Promise<void> {
  const expected = referenceSeeds[table];
  if (!expected) throw new Error('aws_postgres_restore_seed_invalid');
  const tenantColumn = expected.tenantColumn ?? 'tenant_id';
  const result = await client.query<{ payload: string }>(
    `SELECT (to_jsonb(t)-'created_at'-'updated_at'-'published_at')::text AS payload
     FROM "${table}" t WHERE "${tenantColumn}"='default' ORDER BY id LIMIT $1`,
    [expected.rows + 1]
  );
  const digest = createHash('sha256')
    .update(result.rows.map((row) => row.payload).join('\n'))
    .digest('hex');
  if (result.rows.length !== expected.rows || digest !== expected.sha256)
    throw new Error('aws_postgres_restore_seed_invalid');
}

/** Replace only exact fresh-install seeds when restoring the real default tenant. */
export async function preparePostgresReferenceSeeds(
  client: Client,
  tenantId: string,
  selectedDatasetIds: ReadonlySet<string>
): Promise<void> {
  for (const table of Object.keys(referenceSeeds)) await verifyPostgresReferenceSeed(client, table);
  if (tenantId !== 'default') return;
  // Reverse foreign-key order. Constraints and all trigger guards remain enabled.
  for (const table of [
    'flow_assignments',
    'flow_versions',
    'flows',
    'consent_statement_versions',
    'consent_statements',
    'custom_claim_schemas',
    'oidc_scopes',
    'screens',
    'core_event_outbox',
    'tenants',
  ]) {
    if (selectedDatasetIds.has(`core.${table}`)) {
      const tenantColumn = referenceSeeds[table]?.tenantColumn ?? 'tenant_id';
      await client.query(`DELETE FROM "${table}" WHERE "${tenantColumn}"='default'`);
    }
  }
}
