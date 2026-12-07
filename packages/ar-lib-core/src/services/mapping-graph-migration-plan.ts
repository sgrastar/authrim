import {
  mappingGraphMigrationStatements,
  type MappingGraphMigrationQuery,
} from './mapping-graph-migration';

export const MAPPING_GRAPH_MIGRATION_FILE = '023_mapping_rule_graph.sql';

/**
 * The 023 SQL inside a migration file and the recompilation statements that follow it.
 * `before` and `after` are the other sections of a consolidated release delta; both are empty
 * for the bare 023 file. Run `before`, `section`, `statements`, then `after`, in one transaction.
 */
export interface MappingGraphMigrationPlan {
  before: string;
  section: string;
  statements: string[];
  after: string;
}

// The release tool writes each source of a consolidated delta under this banner.
const SECTION_MARKER = /^-- =+\n-- Consolidated from (.+)\n-- =+\n/gmu;
// 021 adds this column, so it is missing while 023's guard is read before an earlier section runs.
const STEP_TARGET_COLUMN = /ALTER TABLE mapping_transform_steps ADD COLUMN target_ref_json\b/u;

function locateSection(
  path: string,
  sql: string
): Pick<MappingGraphMigrationPlan, 'before' | 'section' | 'after'> | null {
  if (path === MAPPING_GRAPH_MIGRATION_FILE) return { before: '', section: sql, after: '' };
  const markers = [...sql.matchAll(SECTION_MARKER)];
  const index = markers.findIndex((marker) => marker[1] === MAPPING_GRAPH_MIGRATION_FILE);
  if (index < 0) return null;
  const start = markers[index].index;
  const end = markers[index + 1]?.index ?? sql.length;
  return { before: sql.slice(0, start), section: sql.slice(start, end), after: sql.slice(end) };
}

/**
 * Plan the 023 mapping-graph step for a migration file, or return null when the file holds no
 * 023 SQL. The guard and graph material are read before the file runs. Sections before 023 in a
 * consolidated delta leave the read tables unchanged, except that 021 adds the always-null
 * `mapping_transform_steps.target_ref_json`; the reads see that column as null until it exists.
 */
export async function mappingGraphMigrationPlan(
  path: string,
  sql: string,
  query: MappingGraphMigrationQuery
): Promise<MappingGraphMigrationPlan | null> {
  const located = locateSection(path, sql);
  if (!located) return null;
  const read: MappingGraphMigrationQuery = STEP_TARGET_COLUMN.test(located.before)
    ? (statement) =>
        query(
          `WITH mapping_transform_steps AS (SELECT *, NULL AS target_ref_json FROM main.mapping_transform_steps) ${statement}`
        )
    : query;
  return { ...located, statements: await mappingGraphMigrationStatements(located.section, read) };
}
