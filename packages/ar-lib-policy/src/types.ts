/**
 * Policy Core Types
 *
 * Type definitions for the policy evaluation engine.
 * Phase 1: Role-based access control with scoped roles.
 */

import type { ScopeType, UserType } from '@authrim/ar-lib-core';

/**
 * Subject context for policy evaluation
 * Contains all RBAC-relevant information about the subject (user/service)
 */
export interface PolicySubject {
  /** Subject identifier (user ID) */
  id: string;

  /** User type classification */
  userType?: UserType;

  /** Roles assigned to the subject */
  roles: SubjectRole[];

  /**
   * Ids of the subject's effective groups (direct memberships and their ancestors). Undefined
   * means the memberships are unknown (not "none"): every group condition is then unmet.
   */
  groupIds?: string[];

  /**
   * Groups whose membership is not known (neither in `groupIds` nor known not to be): a group
   * condition naming one is not met, the negative one included.
   */
  unknownGroupIds?: string[];

  /** Relationships where this subject is the parent/guardian */
  relationships?: SubjectRelationship[];
}

/**
 * Role assigned to a subject with scope information
 */
export interface SubjectRole {
  /** Role name (e.g., 'admin', 'end_user', or a role the operator created) */
  name: string;

  /** Scope of the role */
  scope: ScopeType;

  /** Scope target (e.g., 'group:grp_123', 'resource:doc_456') */
  scopeTarget?: string;

  /** Expiration timestamp (UNIX milliseconds) */
  expiresAt?: number;
}

/**
 * Relationship between subjects
 */
export interface SubjectRelationship {
  /** Related subject ID */
  relatedSubjectId: string;

  /** Type of relationship */
  relationshipType: RelationshipType;

  /** Expiration timestamp (UNIX milliseconds) */
  expiresAt?: number;
}

/**
 * Types of relationships between subjects
 */
export type RelationshipType =
  | 'parent_of'
  | 'guardian_of'
  | 'manager_of'
  | 'assistant_of'
  | 'delegate_of';

/**
 * Resource context for policy evaluation
 */
export interface PolicyResource {
  /** Resource type (e.g., 'document', 'project', 'user') */
  type: string;

  /** Resource identifier */
  id: string;

  /** Owner subject ID */
  ownerId?: string;

  /** Ids of the groups this resource belongs to */
  groupIds?: string[];

  /** Additional attributes for policy evaluation */
  attributes?: Record<string, unknown>;
}

/**
 * Action being requested
 */
export interface PolicyAction {
  /** Action name (e.g., 'read', 'write', 'delete', 'manage') */
  name: string;

  /** Optional sub-action or operation */
  operation?: string;
}

/**
 * Request count data for rate-based policy evaluation
 * Populated by the caller (e.g., from Durable Objects or KV)
 */
export interface RequestCountData {
  /** Count key identifier (e.g., 'user:user_123:api:read') */
  key: string;
  /** Current request count in the window */
  count: number;
  /** Window duration in seconds */
  windowSeconds: number;
  /** When the current window resets (Unix timestamp in seconds) */
  resetAt: number;
}

/**
 * Environment context for policy evaluation
 * Contains request-level information like IP, location, etc.
 */
export interface PolicyEnvironment {
  /** Client IP address */
  clientIp?: string;
  /** Country code from CF-IPCountry or GeoIP */
  countryCode?: string;
  /** Region/state */
  region?: string;
  /** City */
  city?: string;
  /** Timezone (IANA format, e.g., 'America/New_York') */
  timezone?: string;
  /** Request counts for rate-based conditions (populated by caller) */
  requestCounts?: RequestCountData[];
  /** Additional environment attributes */
  [key: string]: unknown;
}

/**
 * Context for policy evaluation request
 */
export interface PolicyContext {
  /** Subject requesting access */
  subject: PolicySubject;

  /** Resource being accessed */
  resource: PolicyResource;

  /** Action being performed */
  action: PolicyAction;

  /** Request timestamp */
  timestamp: number;

  /** Environment context (IP, country, timezone, etc.) */
  environment?: PolicyEnvironment;
}

/**
 * Result of policy evaluation
 */
export interface PolicyDecision {
  /** Whether access is allowed */
  allowed: boolean;

  /** Reason for the decision */
  reason: string;

  /** Which policy/rule made this decision */
  decidedBy?: string;

  /** Additional details about the decision */
  details?: Record<string, unknown>;
}

/**
 * Policy rule definition
 */
export interface PolicyRule {
  /** Unique rule identifier */
  id: string;

  /** Human-readable name */
  name: string;

  /** Rule description */
  description?: string;

  /** Priority (higher = evaluated first) */
  priority: number;

  /** Effect when rule matches */
  effect: 'allow' | 'deny';

  /** Conditions that must be met */
  conditions: PolicyCondition[];
}

/**
 * Policy condition definition
 */
export interface PolicyCondition {
  /** Condition type */
  type: ConditionType;

  /** Condition parameters */
  params: Record<string, unknown>;
}

/**
 * Types of policy conditions
 */
export type ConditionType =
  // Role-based conditions (RBAC)
  | 'has_role' // Subject has specific role
  | 'has_any_role' // Subject has any of specified roles
  | 'has_all_roles' // Subject has all specified roles
  // Ownership conditions
  | 'is_resource_owner' // Subject owns the resource
  // Group conditions (the subject's effective groups)
  | 'in_group' // Subject is in a group
  | 'in_any_group' // Subject is in any of the groups
  | 'in_all_groups' // Subject is in all of the groups
  | 'not_in_any_group' // Subject is in none of the groups (unmet when memberships are unknown)
  | 'same_group' // Subject shares a group with the resource
  // Relationship conditions
  | 'has_relationship' // Subject has relationship with resource owner
  // User type conditions
  | 'user_type_is' // Subject's user type matches
  // Attribute-based conditions (ABAC) - Phase 3
  | 'attribute_equals' // Subject has attribute with specific value
  | 'attribute_exists' // Subject has attribute (any value)
  | 'attribute_in' // Subject attribute value is in a list
  // Resource attribute conditions (the resource's attributes: the server contract's
  // resource_context.attributes, the self contract's resource registry)
  | 'resource_attribute_equals' // Resource attribute equals a value
  | 'resource_attribute_in' // Resource attribute value is in a list
  // Time-based conditions (Phase 4)
  | 'time_in_range' // Current time is within a specific hour range
  | 'day_of_week' // Current day matches allowed days (0=Sun, 6=Sat)
  | 'valid_during' // Current time is within a date range (Unix seconds)
  // Numeric comparisons (Phase 4)
  | 'numeric_gt' // Attribute value > threshold
  | 'numeric_gte' // Attribute value >= threshold
  | 'numeric_lt' // Attribute value < threshold
  | 'numeric_lte' // Attribute value <= threshold
  | 'numeric_eq' // Attribute value == threshold
  | 'numeric_between' // Attribute value is between min and max (inclusive)
  // Geographic conditions (Phase 4)
  | 'country_in' // Request country code is in allowed list
  | 'country_not_in' // Request country code is NOT in blocked list
  | 'ip_in_range' // Request IP is within CIDR range
  // Rate-based conditions (Phase 5)
  | 'request_count_lt' // Request count < limit within window
  | 'request_count_lte' // Request count <= limit within window
  | 'request_count_gt' // Request count > threshold within window
  | 'request_count_gte'; // Request count >= threshold within window

/**
 * Verified attribute for ABAC evaluation
 * Supplied from the canonical subject_verifications (record_kind = 'verified_attribute') model for policy evaluation.
 */
export interface VerifiedAttribute {
  /** Attribute name (e.g., 'age_over_18', 'subscription_tier') */
  name: string;
  /** Attribute value */
  value: string | null;
  /** Source of the attribute (manual, vc, jwt_sd) */
  source: string;
  /** Issuer (DID or URL) for VC-sourced attributes */
  issuer?: string;
  /** Expiration timestamp (UNIX seconds) */
  expiresAt?: number;
}

/**
 * Extended PolicySubject with verified attributes for ABAC
 */
export interface PolicySubjectWithAttributes extends PolicySubject {
  /** Verified attributes for ABAC evaluation */
  verifiedAttributes?: VerifiedAttribute[];
}
