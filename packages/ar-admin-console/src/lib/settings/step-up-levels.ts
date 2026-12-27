/**
 * The levels a tenant may give an operation in `security.admin_step_up_overrides`, from the
 * step-up catalog the API enforces: never below the operation's own level, and approving an L3
 * request is never itself two-person approval (L3).
 */
import { STEP_UP_CATALOG } from './step-up-catalog';

export type RaisedLevel = 'L1' | 'L2' | 'L3';

/** The value as the API holds it: operation → level. */
export type RaisedLevels = Record<string, string>;

export const raisedLevels = (value: unknown): RaisedLevels =>
	value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as RaisedLevels)
		: {};

const LEVELS = ['L1', 'L2', 'L3'] as const;
const NEVER_L3 = 'admin_step_up.approval.decide';

/** What an operation can be set to; none for one the console does not know. */
export function levelChoices(operation: string): RaisedLevel[] {
	if (!Object.hasOwn(STEP_UP_CATALOG, operation)) return [];
	const floor = STEP_UP_CATALOG[operation];
	return LEVELS.filter((level) => level >= floor && (level !== 'L3' || operation !== NEVER_L3));
}

/** Operations that can still be raised above their own level, by name. */
export function raisableOperations(raised: RaisedLevels): string[] {
	return Object.keys(STEP_UP_CATALOG)
		.filter((operation) => !(operation in raised) && levelChoices(operation).length > 1)
		.sort();
}

/** The level an operation starts at when it is added: one above its own. */
export const firstRaisedLevel = (operation: string): RaisedLevel | undefined =>
	levelChoices(operation).find((level) => level > STEP_UP_CATALOG[operation]);
