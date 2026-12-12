import { createHash } from 'node:crypto';
import type { Client } from 'pg';

/** Canonical Core PostgreSQL seed content, excluding installation-time timestamps. */
const referenceSeeds: Readonly<Record<string, { rows: number; sha256: string }>> = {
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
};

export function hasPostgresReferenceSeed(datasetId: string): boolean {
  return datasetId.startsWith('core.') && Object.hasOwn(referenceSeeds, datasetId.slice(5));
}

export async function verifyPostgresReferenceSeed(client: Client, table: string): Promise<void> {
  const expected = referenceSeeds[table];
  if (!expected) throw new Error('aws_postgres_restore_seed_invalid');
  const result = await client.query<{ payload: string }>(
    `SELECT (to_jsonb(t)-'created_at'-'updated_at'-'published_at')::text AS payload
     FROM "${table}" t WHERE tenant_id='default' ORDER BY id LIMIT $1`,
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
  for (const table of ['flow_assignments', 'flow_versions', 'flows', 'oidc_scopes', 'screens'])
    if (selectedDatasetIds.has(`core.${table}`))
      await client.query(`DELETE FROM "${table}" WHERE tenant_id='default'`);
}
