import type { MessageKey } from '#lib/i18n/messages/ja.js';
import type { IconName } from '#lib/ui/icons/icons.js';
import type { NavRequirement } from './nav-access';

/** Which kind of subject an area manages. Drives the accent colour of the category. */
export type AreaScope = 'enduser' | 'client' | 'tenant' | 'platform';

/**
 * How an item behaves when opened in platform scope.
 * - inherit  : the value set here is the default for every tenant (default)
 * - lookup   : cross-tenant search, not a setting
 * - tenant   : cannot be set at platform level; switch to a tenant
 * - template : shares a definition while tenant-specific values stay in each tenant
 */
export type PlatformTreatment = 'inherit' | 'lookup' | 'tenant' | 'template';

export interface NavItem {
	id: string;
	label: MessageKey;
	/**
	 * The page owns the left column, so no left nav is shown. Service flows: the list needs
	 * the width, and the flow editor puts the flow diagram there instead.
	 */
	ownsSide?: boolean;
	platform?: PlatformTreatment;
	/** Message key prefix of a retirement note (what must be resolved before removal). */
	retire?: string;
	badge?: string;
	/** What the page needs; admins who could not use it do not see the item (nav-access.ts). */
	requires?: NavRequirement;
	/**
	 * The page has pages of its own one level down (`…/<item>/<id>`, a record's editor): they are
	 * shown as the item, in its place in the navigation. Other paths under the item are unknown.
	 */
	details?: boolean;
	/**
	 * The captioned group the item belongs to: a small caption is drawn above the first visible
	 * item of each run of items sharing the key. Items without it follow the previous group's
	 * items without a caption (use `spaced` to set one apart).
	 */
	group?: MessageKey;
	/** A little room above the item, to set it apart from the group above (no caption). */
	spaced?: boolean;
}

export interface NavArea {
	id: string;
	label: MessageKey;
	icon: IconName;
	scope: AreaScope;
	badge?: string;
	children: readonly NavItem[];
}

export interface TopEntry {
	id: string;
	label?: MessageKey;
	icon?: IconName;
	scope?: AreaScope;
	/** Areas shown together under this category; the first one is the landing area. */
	merges?: readonly string[];
	inherited?: boolean;
}

export type ScopeKind = 'tenant' | 'platform';
