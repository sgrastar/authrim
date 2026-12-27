/**
 * Where the field that chooses roles for two-person approval gets the tenant's admin roles from.
 * The page that knows the tenant provides it; the field is one of many `SettingField` draws and
 * takes no client of its own.
 */
import { getContext, setContext } from 'svelte';
import type { RoleChoice } from '#lib/api/admin-team.js';

export type StepUpRoleSource = (signal?: AbortSignal) => Promise<RoleChoice[]>;

const KEY = Symbol('step-up-roles');

export const setStepUpRoleSource = (source: StepUpRoleSource): void => {
	setContext(KEY, source);
};

export const stepUpRoleSource = (): StepUpRoleSource | undefined =>
	getContext<StepUpRoleSource | undefined>(KEY);
