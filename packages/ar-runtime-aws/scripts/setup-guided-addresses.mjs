/**
 * The public addresses a new environment is asked for once it is built, and what each must answer.
 *
 * Everything comes from src/ingress/route-inventory.json and the host layout: which host answers
 * for which role is `servedRoles`, which entry this build serves is `servesEntry` (both from
 * edge-behaviours.mjs, which the CloudFront behaviours are generated with). Asking the live hosts
 * then finds a distribution, a behaviour or a dispatch rule that disagrees with the list.
 *
 * The requests are GETs without credentials, so an entry is asked for only when a GET says
 * something about it (see `probePath`). Entries the build will serve later are not asked for.
 */
import { URL } from 'node:url';
import {
  buildStage,
  hostRoles,
  needsOtherLoginHost,
  readInventory,
  servedRoles,
  servesEntry,
} from './edge-behaviours.mjs';

/**
 * Whether a host with `roles` answers the entry, as the host dispatch decides it
 * (`dispatchAwsRequest`): the API's paths belong to the issuer host, and a login host of its own
 * forwards the ones the login UI needs. Readiness of a console host is `console-ready`'s check.
 */
function hostAnswers(roles, entry) {
  if (entry.role === 'admin') return roles.has('admin');
  if (entry.role === 'login-ui') return roles.has('login');
  return roles.has('issuer') || (roles.has('login') && entry.servedOnSeparateLoginHost);
}

/**
 * Served for POST only: the API answers a GET of these with the same 404 as an unknown path
 * (`isAwsTokenRoute`, `isAwsTokenManagementRoute`), so a GET cannot tell them from a missing one.
 */
export const POST_ONLY_PATHS = Object.freeze(['/token', '/revoke', '/revoke/batch', '/introspect']);

/**
 * Login UI entries with no page at the pattern itself: the page to ask for instead, or null when
 * the address depends on what the tenant has published (a statement's own name).
 */
const PAGE_BELOW = Object.freeze({ '/enroll': '/enroll/passkey', '/statements': null });

/** What the address check sends for a parameter a page needs: a token no invitation has. */
const PROBE_QUERY_VALUE = 'address-check';

/** The query to ask for the entry with, for one served only with a query parameter. */
export const probeQuery = (entry) =>
  entry.requiredQueryParameter === undefined
    ? ''
    : `?${entry.requiredQueryParameter}=${PROBE_QUERY_VALUE}`;

/**
 * The path to ask for, or undefined when a GET would prove nothing. An exact pattern and a prefix
 * pattern without `/*` ("the path itself or below it") are paths themselves; a `/*` pattern names
 * no page. A refused entry is refused at the pattern itself.
 */
export function probePath(entry) {
  if (entry.pattern.endsWith('/*')) return undefined;
  if (entry.aws === 'refused') return entry.pattern;
  if (POST_ONLY_PATHS.includes(entry.pattern)) return undefined;
  if (Object.hasOwn(PAGE_BELOW, entry.pattern)) return PAGE_BELOW[entry.pattern] ?? undefined;
  return entry.pattern;
}

/**
 * `{ url, expected }` for every host of `layout` and every inventory entry its roles cover:
 * `served` for one this build serves, `refused` for one AWS declares refused, and for one that only
 * works on the login origin when the host is not one. One served only with a query parameter is asked
 * for twice: `served` with it, `refused` without.
 */
export function publicAddressProbes({ layout, stage = buildStage(), inventory = readInventory() }) {
  const probes = [];
  for (const [host, ownRoles] of hostRoles(layout)) {
    const roles = servedRoles(ownRoles);
    for (const entry of inventory.entries) {
      if (!hostAnswers(roles, entry)) continue;
      if (entry.aws !== 'refused' && !servesEntry(entry, stage)) continue;
      const refused = entry.aws === 'refused' || needsOtherLoginHost(entry, ownRoles);
      const path = probePath(entry);
      if (path === undefined) continue;
      const query = probeQuery(entry);
      probes.push({
        url: new URL(`${path}${refused ? '' : query}`, `https://${host}`).href,
        expected: refused ? 'refused' : 'served',
      });
      if (query && !refused)
        probes.push({ url: new URL(path, `https://${host}`).href, expected: 'refused' });
    }
  }
  return probes;
}

/**
 * What an answer means for an address:
 * - no answer (0), a 5xx or a 429 says nothing about the route yet: `waiting`;
 * - a refused address must answer 404;
 * - a served one must not answer 404, nor 403: no handler refuses a GET without credentials that
 *   way, only CloudFront, the static bucket or an origin that does not trust the distribution
 *   does. Every other status comes from the handler: 200 (pages, discovery), 3xx (the login UI's
 *   entry, logout), 400 (`/authorize` without parameters), 401 (`/userinfo`, `/me/devices`),
 *   405 (`/api/set-language`, which takes a POST).
 */
export function judgeAddress(expected, statusCode) {
  if (!Number.isInteger(statusCode) || statusCode < 200 || statusCode >= 500 || statusCode === 429)
    return 'waiting';
  if (expected === 'refused') return statusCode === 404 ? 'match' : 'mismatch';
  return statusCode === 404 || statusCode === 403 ? 'mismatch' : 'match';
}

/**
 * Asks for every probe, one after another. `{ waitingFor }` at the first address that cannot be
 * judged yet (the caller asks again later), otherwise `{ checked, mismatches }`. `check` throws once
 * the operator interrupted: before a request, so none starts after a signal, and after it, so
 * its answer never ends the check as a result.
 */
export async function checkPublicAddresses(probes, get, check = () => undefined) {
  const mismatches = [];
  for (const { url, expected } of probes) {
    check();
    const statusCode = (await get(url, { statusOnly: true }))?.statusCode ?? 0;
    check();
    const verdict = judgeAddress(expected, statusCode);
    if (verdict === 'waiting') return { waitingFor: { url, expected, statusCode } };
    if (verdict === 'mismatch') mismatches.push({ url, expected, statusCode });
  }
  return { checked: probes.length, mismatches };
}
