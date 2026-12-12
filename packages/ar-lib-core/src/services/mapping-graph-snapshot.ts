/** The exact persisted graph material shared by compile and the deploy-time 023 migration. */
export function mappingGraphMaterialSql(legacy = false): string {
  const target = legacy
    ? `COALESCE((SELECT t.target_ref_json FROM mapping_transform_steps t WHERE t.tenant_id=r.tenant_id AND t.rule_id=r.id),
       (SELECT e.target_ref_json FROM mapping_rule_edges e WHERE e.tenant_id=r.tenant_id AND e.rule_id=r.id))`
    : 'r.target_ref_json';
  const outputStep = legacy
    ? '(SELECT t.id FROM mapping_transform_steps t WHERE t.tenant_id=r.tenant_id AND t.rule_id=r.id)'
    : 'r.output_step_id';
  const outputEdge = legacy
    ? `CASE WHEN NOT EXISTS (SELECT 1 FROM mapping_transform_steps t WHERE t.tenant_id=r.tenant_id AND t.rule_id=r.id)
       THEN (SELECT e.id FROM mapping_rule_edges e WHERE e.tenant_id=r.tenant_id AND e.rule_id=r.id) END`
    : 'r.output_edge_id';
  const inputs = legacy
    ? `CASE WHEN t.edge_id IS NULL THEN json('[]') ELSE json_array(json_object('position',0,'edge_id',t.edge_id,'input_step_id',NULL,'name',NULL)) END`
    : `(SELECT json_group_array(json_object('position',i.position,'edge_id',i.edge_id,'input_step_id',i.input_step_id,'name',i.name))
        FROM (SELECT * FROM mapping_transform_step_inputs WHERE tenant_id=t.tenant_id AND step_id=t.id ORDER BY position) i)`;
  return `SELECT v.tenant_id, v.id AS version_id,
    (SELECT json_group_array(json_object('id',r.id,'target_ref_json',${target},
      'output_edge_id',${outputEdge},'output_step_id',${outputStep},
      'edges',(SELECT json_group_array(json_object('id',e.id,'source_ref_json',e.source_ref_json,'target_ref_json',e.target_ref_json,'edge_kind',e.edge_kind))
        FROM (SELECT * FROM mapping_rule_edges WHERE tenant_id=r.tenant_id AND rule_id=r.id ORDER BY display_order,id) e),
      'steps',(SELECT json_group_array(json_object('id',t.id,'operation',t.operation,'parameters_json',t.parameters_json,'inputs',json(${inputs})))
        FROM (SELECT * FROM mapping_transform_steps WHERE tenant_id=r.tenant_id AND rule_id=r.id ORDER BY step_order,id) t)))
     FROM (SELECT * FROM mapping_rules WHERE tenant_id=v.tenant_id AND field_mapping_version_id=v.id ORDER BY priority,created_at,rowid) r) AS graph_json
    FROM field_mapping_versions v`;
}

export interface StoredFieldMappingActivation {
  id: string;
  field_mapping_version_id: string;
  activation_scope_json: string;
  lifecycle_state: string;
  active_from: number | null;
  active_until: number | null;
  activated_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface StoredAuthoringStepInput {
  position: number;
  edge_id: string | null;
  input_step_id: string | null;
  name: string | null;
}

export interface StoredAuthoringTransformStep {
  id: string;
  step_order: number;
  operation: string;
  parameters_json: string | null;
  target_ref_json?: string | null;
  created_at: number;
  updated_at: number;
  inputs: StoredAuthoringStepInput[];
}

export interface StoredAuthoringRuleEdge {
  id: string;
  source_ref_json: string;
  target_ref_json: string;
  edge_kind: string;
  display_order: number;
  created_at: number;
  updated_at: number;
}

export interface StoredAuthoringValidationRule {
  id: string;
  rule_id: string | null;
  target_ref_json: string;
  validation_kind: string;
  severity: string;
  parameters_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface StoredAuthoringRule {
  id: string;
  rule_key: string;
  rule_kind: string;
  action: string;
  priority: number;
  scope_json: string | null;
  condition_json: string | null;
  metadata_json: string | null;
  output_edge_id: string | null;
  output_step_id: string | null;
  target_ref_json: string | null;
  created_at: number;
  updated_at: number;
  edges: StoredAuthoringRuleEdge[];
  steps: StoredAuthoringTransformStep[];
  validation_rules?: StoredAuthoringValidationRule[];
}

export interface StoredAuthoringGraph {
  rules: StoredAuthoringRule[];
  validation_rules?: StoredAuthoringValidationRule[];
}

export interface StoredMappingReleaseRule {
  id: string;
  destination_type: string;
  destination_id: string | null;
  source_ref_json: string;
  release_action: string;
  legal_basis: string | null;
  purpose: string | null;
  condition_json: string | null;
  priority: number;
  created_at: number;
  updated_at: number;
}

export interface StoredMappingConflictRule {
  id: string;
  target_ref_json: string;
  conflict_strategy: string;
  source_priority_json: string | null;
  condition_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface StoredMappingPolicies {
  release_rules: StoredMappingReleaseRule[];
  conflict_rules: StoredMappingConflictRule[];
}

export interface StoredCompiledMappingSnapshot {
  id: string;
  catalog_version_id: string | null;
  snapshot_hash: string;
  compatibility_range: string | null;
  artifact_ref: string | null;
  lifecycle_state: string;
  compiled_at: number;
  activated_at: number | null;
  expires_at: number | null;
  metadata_json: string | null;
}

export interface StoredDependencyGraphSnapshot {
  id: string;
  snapshot_hash: string;
  graph_json: string;
  created_at: number;
}

export interface StoredCatalogEntry {
  id: string;
  stable_field_id: string;
  namespace: string;
  path: string;
  target_taxonomy: string;
  value_type: string;
  cardinality: string;
  classification: string;
  aliases_json: string | null;
  validation_json: string | null;
  ui_group_key?: string | null;
  ui_group_label?: string | null;
  ui_group_order?: number;
  ui_field_order?: number;
  examples_json?: string | null;
  note?: string | null;
  created_at: number;
  updated_at: number;
}

export function parseStoredAuthoringGraph(raw: string | null | undefined): StoredAuthoringGraph {
  if (!raw) return { rules: [] };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { rules: [] };
    const record = parsed as Record<string, unknown>;
    return {
      rules: Array.isArray(record.rules) ? (record.rules as StoredAuthoringRule[]) : [],
      ...(Array.isArray(record.validation_rules)
        ? { validation_rules: record.validation_rules as StoredAuthoringValidationRule[] }
        : {}),
    };
  } catch {
    return { rules: [] };
  }
}

export function parseStoredJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/**
 * Enforces in application code the graph invariants previously enforced by SQLite triggers
 * (`mapping_rules_graph_insert/update` and `mapping_step_inputs_owner_insert/update`).
 */
export function assertStoredAuthoringGraphInvariants(graph: StoredAuthoringGraph): void {
  const seenRuleKeys = new Set<string>();
  const seenRuleIds = new Set<string>();
  for (const rule of graph.rules) {
    if (seenRuleIds.has(rule.id) || seenRuleKeys.has(rule.rule_key)) {
      throw new Error('duplicate_rule_key');
    }
    seenRuleIds.add(rule.id);
    seenRuleKeys.add(rule.rule_key);
    if (
      (rule.output_edge_id !== null && rule.output_step_id !== null) ||
      (rule.output_edge_id !== null || rule.output_step_id !== null) !==
        (rule.target_ref_json !== null)
    ) {
      throw new Error('invalid_reference: rule requires exactly one output and a target');
    }
    const edgeIds = new Set(rule.edges.map((edge) => edge.id));
    const stepIds = new Set(rule.steps.map((step) => step.id));
    const seenStepOrders = new Set<number>();
    for (const step of rule.steps) {
      if (seenStepOrders.has(step.step_order)) {
        throw new Error('duplicate_step_order');
      }
      seenStepOrders.add(step.step_order);
      const sortedInputs = [...(step.inputs ?? [])].sort((a, b) => a.position - b.position);
      for (let idx = 0; idx < sortedInputs.length; idx++) {
        const input = sortedInputs[idx];
        if (input.position < 0 || input.position !== idx) {
          throw new Error('invalid_reference: input positions must be contiguous');
        }
        if ((input.edge_id !== null) === (input.input_step_id !== null)) {
          throw new Error('invalid_reference: step input requires either edge_id or input_step_id');
        }
        if (input.edge_id !== null && !edgeIds.has(input.edge_id)) {
          throw new Error('invalid_reference: step inputs must belong to the same tenant and rule');
        }
        if (input.input_step_id !== null && !stepIds.has(input.input_step_id)) {
          throw new Error('invalid_reference: step inputs must belong to the same tenant and rule');
        }
        if (input.name !== null && input.name.trim().length === 0) {
          throw new Error('invalid_reference: step input name must not be blank');
        }
      }
    }
  }
}

/**
 * Produces the canonical compile material array from `authoring_graph_json`, matching the exact
 * structure and ordering of `mappingGraphMaterialSql()` across SQLite and PostgreSQL.
 */
export function buildMappingGraphMaterialFromAuthoringGraph(
  graph: StoredAuthoringGraph
): unknown[] {
  const rules = [...(graph.rules ?? [])]
    .map((rule, index) => ({ rule, index }))
    .sort(
      (a, b) =>
        a.rule.priority - b.rule.priority ||
        a.rule.created_at - b.rule.created_at ||
        a.index - b.index
    )
    .map(({ rule }) => rule);
  return rules.map((rule) => {
    const edges = [...(rule.edges ?? [])].sort(
      (a, b) => a.display_order - b.display_order || a.id.localeCompare(b.id)
    );
    const steps = [...(rule.steps ?? [])].sort(
      (a, b) => a.step_order - b.step_order || a.id.localeCompare(b.id)
    );
    return {
      id: rule.id,
      target_ref_json: rule.target_ref_json,
      output_edge_id: rule.output_edge_id,
      output_step_id: rule.output_step_id,
      edges: edges.map((edge) => ({
        id: edge.id,
        source_ref_json: edge.source_ref_json,
        target_ref_json: edge.target_ref_json,
        edge_kind: edge.edge_kind,
      })),
      steps: steps.map((step) => ({
        id: step.id,
        operation: step.operation,
        parameters_json: step.parameters_json,
        inputs: [...(step.inputs ?? [])]
          .sort((a, b) => a.position - b.position)
          .map((input) => ({
            position: input.position,
            edge_id: input.edge_id,
            input_step_id: input.input_step_id,
            name: input.name,
          })),
      })),
    };
  });
}

export function canonicalMappingGraphJson(value: unknown): string {
  const sort = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sort);
    if (typeof item !== 'object' || item === null) return item;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(item).sort()) {
      const entry: unknown = Reflect.get(item, key);
      if (entry !== undefined) result[key] = sort(entry);
    }
    return result;
  };
  return JSON.stringify(sort(value));
}
