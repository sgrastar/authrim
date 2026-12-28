/**
 * The rows a tenant's sign-in rests on, of the Core database and of the attribute mappings in the
 * Admin database, as a write of the Admin API would leave them: a reader that answers a readiness
 * check's own statements as if the write had been made. The statement keeps its text except for the
 * name of a changed table, which becomes a common table expression with the change laid over the
 * stored rows, so the database evaluates the check's own conditions and nothing of them is repeated
 * here. Only SELECT rights are needed, and nothing is written.
 *
 * It refuses rather than reads past a change: an expression has only the columns of
 * `SIGN_IN_COLUMNS`, so a check that starts to read another column fails (and with it the
 * judgement) until the column is added here and to the writes that change it.
 */
import {
  PLATFORM_MAPPING_TENANT_ID,
  type AdminSignInRowChange,
  type AdminSignInTable,
} from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { AWS_LOGIN_UI_CLIENT_ID } from '../tenant/tenant-readiness';
import { LOGIN_SCREEN_REF } from '../ui/passkey-flow-profile';

type Value = string | number | null;
type Row = Readonly<Record<string, Value>>;
type ColumnType = 'TEXT' | 'BIGINT';

/** The columns the readiness checks read of each table a served route can change. */
export const SIGN_IN_COLUMNS: Readonly<
  Record<AdminSignInTable, Readonly<Record<string, ColumnType>>>
> = {
  flow_assignments: {
    tenant_id: 'TEXT',
    target_type: 'TEXT',
    target_id: 'TEXT',
    flow_kind: 'TEXT',
    flow_id: 'TEXT',
    enabled: 'BIGINT',
  },
  flows: {
    id: 'TEXT',
    tenant_id: 'TEXT',
    status: 'TEXT',
    deleted_at: 'BIGINT',
    published_version_id: 'TEXT',
  },
  flow_versions: {
    id: 'TEXT',
    tenant_id: 'TEXT',
    flow_id: 'TEXT',
    runtime_snapshot_json: 'TEXT',
    editor_snapshot_json: 'TEXT',
  },
  screens: {
    id: 'TEXT',
    tenant_id: 'TEXT',
    screen_key: 'TEXT',
    display_name: 'TEXT',
    description: 'TEXT',
    screen_kind: 'TEXT',
    fields_json: 'TEXT',
    localizations_json: 'TEXT',
    settings_json: 'TEXT',
    is_active: 'BIGINT',
    is_system: 'BIGINT',
  },
  oauth_clients: {
    tenant_id: 'TEXT',
    client_id: 'TEXT',
    application_type: 'TEXT',
    allowed_channels: 'TEXT',
    client_secret_hash: 'TEXT',
    enabled: 'BIGINT',
    identity_mapping: 'TEXT',
  },
  web_origin_registry: {
    tenant_id: 'TEXT',
    client_id: 'TEXT',
    origin: 'TEXT',
    handoff_allowed: 'BIGINT',
    is_active: 'BIGINT',
  },
  // What the tenant runtime's mapping reader may read of them (identity-mapping-grant-columns.ts).
  field_mapping_sets: {
    id: 'TEXT',
    tenant_id: 'TEXT',
    is_template: 'BIGINT',
    lifecycle_state: 'TEXT',
    activations_json: 'TEXT',
  },
  field_mapping_versions: {
    id: 'TEXT',
    tenant_id: 'TEXT',
    field_mapping_set_id: 'TEXT',
    version_label: 'TEXT',
    field_mapping_hash: 'TEXT',
    compatibility_range: 'TEXT',
    authoring_graph_json: 'TEXT',
    compiled_snapshots_json: 'TEXT',
    active_snapshot_id: 'TEXT',
    catalog_version_id: 'TEXT',
    compiled_snapshot_hash: 'TEXT',
    compiled_snapshot_state: 'TEXT',
  },
};

const MAPPING_ACTIVATION_ROUTES = [
  'POST /api/admin/identity-mapping/sets',
  'PUT /api/admin/identity-mapping/sets/:id',
  'DELETE /api/admin/identity-mapping/sets/:id',
  'PUT /api/admin/identity-mapping/inbound/op/:id',
  'PUT /api/admin/identity-mapping/inbound/idp/:id',
] as const;

/**
 * Every Core table the readiness of a tenant reads, with the routes of the Admin API's widest
 * profile that write what it reads there, for better or worse: each asks the guard first and
 * commits with its fence. None where no served route writes such a row. Not listed, since nothing
 * reads what they write: `POST /api/admin/flows` (a draft no assignment can name yet),
 * `PATCH /api/admin/flows/:id/protection` (`is_builtin`) and `POST /api/admin/screens` (never under
 * the key of a built-in screen). Creating a tenant writes all of these for a tenant not served yet,
 * and moves the fence itself.
 */
export const AWS_SIGN_IN_CORE_TABLES: Readonly<Record<string, readonly string[]>> = {
  flow_assignments: ['PUT /api/admin/flow-assignments'],
  flows: [
    'PATCH /api/admin/flows/:id',
    'POST /api/admin/flows/:id/publish',
    'PUT /api/admin/clients/:id/service-flow',
  ],
  flow_versions: ['POST /api/admin/flows/:id/publish', 'PUT /api/admin/clients/:id/service-flow'],
  screens: [
    // Both reads also bring the built-in screens up to date.
    'GET /api/admin/screens',
    'GET /api/admin/screens/:id',
    'PUT /api/admin/screens/:id',
    'DELETE /api/admin/screens/:id',
  ],
  oauth_clients: [
    'POST /api/admin/clients',
    'PUT /api/admin/clients/:id',
    'DELETE /api/admin/clients/:id',
    'POST /api/admin/clients/:id/regenerate-secret',
  ],
  // With their client: a delete takes them along.
  web_origin_registry: ['PUT /api/admin/clients/:id', 'DELETE /api/admin/clients/:id'],
  webhook_configs: [],
  // The tenant's key state (`key_manager_state`): no route writes rows of that namespace.
  core_coordination_state: [],
};

/**
 * The same for the Admin tables the identity mapping check reads. A version that was never put in
 * use is not read, so what builds one asks nothing (creating a set, a version, its publication and
 * compile, removing it again), and neither does deleting a set that is off. The catalog versions a
 * save or an incoming mapping makes are new rows that only such a version names. A sign-in's
 * mapping starts to be read, or stops, with the activation these routes write.
 */
export const AWS_SIGN_IN_MAPPING_TABLES: Readonly<Record<string, readonly string[]>> = {
  field_mapping_sets: MAPPING_ACTIVATION_ROUTES,
  field_mapping_versions: MAPPING_ACTIVATION_ROUTES,
  schema_catalog_versions: [],
  mapping_profiles: [],
  mapping_profile_versions: [],
  mapped_identifiers: [],
};

/** The keys of the screens the sign-in step may be drawn with, the system's stand-in included. */
const LOGIN_SCREEN_KEYS: readonly unknown[] = [LOGIN_SCREEN_REF, `${LOGIN_SCREEN_REF}_template`];

/**
 * What a change is to the checks. `takesPart`: it writes a row or a column one of them reads, so it
 * may turn the check either way, and must commit with the fence. `loginFlow` and `mapping`: that
 * check may turn from passing to failing by it, so it must be judged too.
 */
export function signInChecksOf(change: AdminSignInRowChange): {
  takesPart: boolean;
  loginFlow: boolean;
  mapping: boolean;
} {
  const inserts = 'insert' in change;
  const row: Row = inserts ? change.insert : change.where;
  const sets = (...columns: string[]) =>
    'set' in change && columns.some((column) => Object.hasOwn(change.set, column));
  const deletes = 'delete' in change;
  const written = inserts || deletes || sets(...Object.keys(SIGN_IN_COLUMNS[change.table]));
  const loginClient = row.client_id === AWS_LOGIN_UI_CLIENT_ID;
  switch (change.table) {
    case 'flow_assignments': {
      // Only the tenant's own sign-in assignment is read.
      const read = written && row.target_type === 'tenant' && row.flow_kind === 'login';
      return { takesPart: read, loginFlow: read, mapping: false };
    }
    case 'flows': {
      // A flow is read once it is published; a new one is assigned to nothing yet.
      const read = inserts ? row.status === 'published' : written;
      return { takesPart: read, loginFlow: read && !inserts, mapping: false };
    }
    case 'flow_versions': {
      // A version is read once a flow names it as its published one: a change of that flow.
      const read = written && !inserts;
      return { takesPart: read, loginFlow: read, mapping: false };
    }
    case 'screens': {
      // Of the screens only the sign-in step's; any whose key is not told may be that one.
      const read =
        written &&
        (row.screen_key === undefined ||
          LOGIN_SCREEN_KEYS.includes(row.screen_key) ||
          row.id === LOGIN_SCREEN_REF);
      return {
        takesPart: read,
        // It is only looked for: its content decides nothing, and one more takes nothing away.
        loginFlow: read && (deletes || sets('is_active', 'is_system', 'screen_key')),
        mapping: false,
      };
    }
    case 'oauth_clients':
      return {
        // The mapping check goes through every app of the tenant, by its ID and its choice.
        takesPart: loginClient
          ? written
          : inserts || deletes || sets('tenant_id', 'client_id', 'identity_mapping'),
        loginFlow:
          loginClient &&
          (inserts ||
            deletes ||
            sets('enabled', 'application_type', 'allowed_channels', 'client_secret_hash')),
        // A new app that chooses no mapping releases as a sign-in that names no app does, which is
        // checked for every tenant; an app that goes takes its needs with it.
        mapping: inserts ? row.identity_mapping != null : sets('identity_mapping'),
      };
    case 'web_origin_registry': {
      const read = written && loginClient;
      return { takesPart: read, loginFlow: read, mapping: false };
    }
    case 'field_mapping_sets':
    case 'field_mapping_versions':
      // Which set a sign-in reads is the choice of the app, the tenant or the platform, and
      // introspection's is found among all of the tenant's: any of them may be the one.
      return { takesPart: written, loginFlow: false, mapping: written };
  }
}

/**
 * Whether the rows are a mapping the platform owns, which the sign-in of every tenant may read: a
 * tenant's own are read by no other.
 */
export function changesEveryTenant(change: AdminSignInRowChange): boolean {
  if (change.table !== 'field_mapping_sets' && change.table !== 'field_mapping_versions')
    return false;
  const row: Row = 'insert' in change ? change.insert : change.where;
  return row.tenant_id === undefined || row.tenant_id === PLATFORM_MAPPING_TENANT_ID;
}

interface Expression {
  /** What a check's statement names instead of the table. */
  name: string;
  ctes: string[];
  params: Value[];
}

const invalid = (): never => {
  throw new Error('aws_sign_in_rows_unreadable');
};

/** `where` as a condition that is never NULL. */
function matches(columns: Readonly<Record<string, ColumnType>>, where: Row, params: Value[]) {
  const names = Object.keys(where);
  if (names.length === 0) invalid();
  const conditions = names.map((column) => {
    if (!Object.hasOwn(columns, column)) invalid();
    const value = where[column];
    if (value === null) return `${column} IS NULL`;
    params.push(value);
    return `${column} = ?`;
  });
  return `CASE WHEN ${conditions.join(' AND ')} THEN 1 ELSE 0 END`;
}

function lay(table: AdminSignInTable, changes: readonly AdminSignInRowChange[]): Expression {
  const columns = SIGN_IN_COLUMNS[table];
  const names = Object.keys(columns);
  const list = names.join(', ');
  const params: Value[] = [];
  const ctes: string[] = [];
  const typed = (column: string, value: Value): string => {
    params.push(value);
    return `CAST(? AS ${columns[column] ?? invalid()}) AS ${column}`;
  };
  let from: string = table;
  changes.forEach((change, index) => {
    let body: string;
    if ('insert' in change) {
      const row = change.insert;
      const values = names.map((column) => {
        const value = row[column];
        return value === undefined ? invalid() : typed(column, value);
      });
      body = `SELECT ${list} FROM ${from} UNION ALL SELECT ${values.join(', ')}`;
    } else {
      body = `SELECT ${list} FROM ${from} WHERE ${matches(columns, change.where, params)} = 0`;
      if ('set' in change) {
        const { set } = change;
        const values = names.map((column) => {
          const value = set[column];
          return value === undefined ? column : typed(column, value);
        });
        body += ` UNION ALL SELECT ${values.join(', ')} FROM ${from} WHERE ${matches(columns, change.where, params)} = 1`;
      }
    }
    from = `judged_${table}_${String(index)}`;
    ctes.push(`${from} AS (${body})`);
  });
  return { name: from, ctes, params };
}

/** Reads `database` as it would be after `changes`, made in their order. Reads only. */
export function databaseAfterChanges(
  database: DatabaseAdapter,
  changes: readonly AdminSignInRowChange[]
): DatabaseAdapter {
  const byTable = new Map<AdminSignInTable, AdminSignInRowChange[]>();
  for (const change of changes)
    byTable.set(change.table, [...(byTable.get(change.table) ?? []), change]);
  const laid = new Map([...byTable].map(([table, list]) => [table, lay(table, list)]));

  const rewrite = (sql: string, params: unknown[] = []): [string, unknown[]] => {
    const used: Expression[] = [];
    let text = sql;
    for (const [table, expression] of laid) {
      const replaced = text.replace(
        new RegExp(`\\b(FROM|JOIN)(\\s+)${table}\\b`, 'gu'),
        `$1$2${expression.name}`
      );
      // Named in a way not understood here: never answered with the stored rows.
      if (new RegExp(`\\b${table}\\b`, 'u').test(replaced)) invalid();
      if (replaced !== text) used.push(expression);
      text = replaced;
    }
    if (used.length === 0) return [sql, params];
    if (!/^\s*SELECT\b/u.test(text)) invalid();
    return [
      `WITH ${used.flatMap(({ ctes }) => ctes).join(', ')} ${text}`,
      [...used.flatMap((expression) => expression.params), ...params],
    ];
  };
  const reader: Pick<DatabaseAdapter, 'query' | 'queryOne'> = {
    query: async (sql, params, options) => database.query(...rewrite(sql, params), options),
    queryOne: async (sql, params, options) => database.queryOne(...rewrite(sql, params), options),
  };
  // Whatever else a check might call is refused.
  return new Proxy(reader as DatabaseAdapter, {
    get: (target, key) => (Reflect.get(target, key) as unknown) ?? invalid(),
  });
}
