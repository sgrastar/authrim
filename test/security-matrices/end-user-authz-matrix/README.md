# End-user authorization matrix

This suite exercises the end-user authorization models together: RBAC (direct, group and
ancestor-group roles), ABAC (the tenant's `policy_rules`), ReBAC (relationship tuples and group
usersets), and the order in which they decide. Every case runs the production code on the
executable D1 schema (real SQL, two databases: the tenant's metadata and the subject's account)
and observes two surfaces:

- the Check API decision (`UnifiedCheckService.check`: `allowed` and `resolved_via`), and
- the RBAC claims of an ID token and an access token (`authrim_roles`, `authrim_permissions`,
  `authrim_scoped_roles`, `authrim_groups`), built by the functions the token endpoint calls.

The two surfaces are also tied together: the flat `authrim_permissions` claim grants
`documents:read` exactly when the tenant-wide Check does.

Expected results are written in `oracles.ts` from the documented evaluation rules, independently of
production code. Independent meta-tests check the generated sizes, the coverage and that every
oracle can deny, allow and name each deciding stage.

## Matrices

| Matrix                      | Raw size | Legal | Cases | Strength                  | Dimensions                                                                          |
| --------------------------- | -------: | ----: | ----: | ------------------------- | ----------------------------------------------------------------------------------- |
| A: RBAC grants              |    1,500 | 1,030 |   170 | legal pairs + full 3-wise | grant source, scope, permission shape, check level, lifecycle                       |
| B: ABAC × RBAC              |      384 |   312 |   312 | exhaustive                | ABAC flag, RBAC grant, rule effects, condition, membership, target action, contract |
| C: ReBAC                    |      120 |    36 |    36 | exhaustive                | ReBAC flag, tuple kind, membership, relation definition, contract                   |
| D: RBAC × ReBAC × ABAC × ID |      768 |   480 |   480 | exhaustive                | ID-level grant, RBAC state, ReBAC flag and tuple, ABAC flag and rules, contract     |

- A grant source is none, direct, group, ancestor group (the member group is a child of the group
  carrying the role) or direct and group together. Scope is global, tenant, group (matching or
  another group) or resource (matching or another resource). Lifecycle is active, assignment
  expired, membership expired, membership not yet started or group suspended.
- Permission shapes are `documents:read`, `documents:*`, `*:*`, another action and another
  resource, each checked at type level (`documents:read`) and at id level (`documents:doc-1:read`).
- Contracts are `server` (the caller passes resource context and the relationship to check) and
  `self` (an end-user token: the resolver names the relationship, the caller writes nothing).
- Matrix D fixes the order ID-level grant → RBAC → ReBAC → ABAC: the first stage that allows
  decides, a later stage is not consulted, and a tenant deny rule never takes back an earlier allow.

## Rules the oracles pin

- A type-level grant (`documents:read`) does not cover a check naming an id; only `documents:*`
  and `*:*` do.
- Roles with a wildcard need a sufficient grant tier; the matrices use the highest tier.
- A grant through a group needs an active membership (inside its start and end), an active group
  and an unexpired grant; ancestors are followed. A suspended group grants nothing.
- Flat claims (`authrim_roles`, `authrim_permissions`) carry only tenant-wide grants; a group or
  resource scoped grant appears only in `authrim_scoped_roles`.
- ABAC is additive: a rule never overrides an allow of ID-level grants, RBAC or ReBAC. Within the
  rules the highest priority decides (the matrices give the deny rule the higher priority; an edge
  case reverses the priorities). The ABAC and ReBAC flags switch the stages off even
  when rules or relationship parameters are supplied.

## Mutation testing

The production code under test was mutated by scripted, hand-written mutants (one at a time, the
suite run with `--bail`): lifecycle and expiry predicates of memberships, group grants, direct grants,
ID-level grants and tuples, scope matching, wildcard coverage and grant tier, the preference for a
direct grant, the `resolved_via` of group roles, the ABAC and ReBAC flags, rule ordering and the
claim filters. 29 mutants were run and 24 are detected. The first round detected 16 of 27 and
exposed the gaps that `edge.test.ts` now closes (revoked memberships, grant tier, ID-level grant
state, expired tuples, rules handed to a tenant with ABAC off, preference for a direct grant).

Five survive, none of them a gap in what the matrices decide:

- `suspended-group-in-claim`: the claim query filters suspended groups again after
  `resolveSubjectGroups` has dropped them.
- `groups-unknown-not-guarded`: unknown memberships are refused three times over (the service, the
  rule evaluator and the not-in-group condition itself); the evaluator is pinned by the unit tests of
  `ar-lib-policy`.
- `ancestor-grant-expiry-ignored`: the query is the write-side guard that refuses to add a member to
  a group carrying an under-tier wildcard role.
- `tenant-scope-always`: equivalent, since a tenant scope aimed at another tenant is refused by
  `roleScopeTargetError` before the branch the mutant changes.
- `tuple-expiry-ignored`: it changes the three expiry predicates of `rebac-service.ts`, which are
  not decisive for the Check paths exercised here (the expiry predicates of the direct, userset and
  parent-edge reads, in `relation-parser.ts` and `userset.ts`, are mutated and detected separately).

## Running the suite

```sh
pnpm exec vitest run --config vitest.security-matrices.config.ts \
  test/security-matrices/end-user-authz-matrix
```
