<script lang="ts">
	import { tenantsAccess } from '#lib/access/access.js';
	import { adminAccess } from '#lib/access/admin-access.svelte.js';
	import AppShell from './AppShell.svelte';
	import EnvironmentBanner from './EnvironmentBanner.svelte';
	import { resolveNavPath } from './nav';
	import PlaceholderPage from './PlaceholderPage.svelte';
	import type { ScopeOption } from './ScopeSwitcher.svelte';
	import type { ShellNotification } from './notifications';

	/**
	 * Storybook stand-in for the console route: link clicks inside the frame update the location
	 * in place, so the category turn and scope flip can be tried without a router.
	 */
	interface Props {
		path?: string;
		/** What the header's notification area holds; the area is always there, empty by default. */
		notifications?: readonly ShellNotification[];
		/** An administrator of one tenant only: the header shows a plain scope, not a switcher. */
		singleScope?: boolean;
		/** Enough tenants to exercise the switcher's scrolling list. */
		manyScopes?: boolean;
		/** A tenant administrator of several tenants: no platform entry, so no tenant list link. */
		noPlatform?: boolean;
		/** The platform's environment notice, in the shell's banner slot (none by default). */
		environmentBanner?: { text: string; textLocalizations?: Record<string, string> };
		/** The addresses whose page is built; the rest are marked as under construction. */
		built?: readonly string[];
	}

	let {
		path = '/admin/users/all',
		notifications = [],
		singleScope = false,
		manyScopes = false,
		noPlatform = false,
		environmentBanner,
		built
	}: Props = $props();

	// Information is dismissed in place; the demo keeps what is left.
	let dismissed = $state<string[]>([]);
	const shown = $derived(notifications.filter((item) => !dismissed.includes(item.id)));

	let current = $state('');
	const location = $derived(
		resolveNavPath((current || path).split('?')[0]) ?? resolveNavPath('/admin')!
	);

	const allScopes: ScopeOption[] = [
		{ id: 'platform', kind: 'platform', name: 'プラットフォーム全体', mark: '◆' },
		{
			id: 'acme',
			kind: 'tenant',
			name: 'Acme Corporation',
			mark: 'A',
			status: { label: 'Active', tone: 'success' }
		},
		{
			id: 'globex',
			kind: 'tenant',
			name: 'Globex Inc.',
			mark: 'G',
			status: { label: 'Suspended', tone: 'warning' }
		}
	];
	const manyTenantScopes: ScopeOption[] = [
		...allScopes,
		...Array.from({ length: 24 }, (_, index) => ({
			id: `demo-${index + 1}`,
			kind: 'tenant' as const,
			name: `Demo tenant ${String(index + 1).padStart(2, '0')}`,
			mark: 'D',
			// The first is on its way out: listed with its state, but not to be chosen. (A deleted
			// tenant is not listed at all; the console route leaves it out.)
			status:
				index === 0
					? { label: 'Deleting', tone: 'danger' as const }
					: { label: 'Active', tone: 'success' as const },
			disabled: index === 0
		}))
	];
	const scopes = $derived(
		(singleScope
			? allScopes.filter((s) => s.id === 'acme')
			: manyScopes
				? manyTenantScopes
				: allScopes
		).filter((s) => !noPlatform || s.kind !== 'platform')
	);
	// As the console route decides it: the admin must be able to read the tenant list.
	const tenantListHref = $derived(
		scopes.some((s) => s.kind === 'platform') && tenantsAccess(adminAccess.current).read
			? '/admin/platform/tenants/list'
			: undefined
	);
	let tenant = $state('acme');

	function intercept(event: MouseEvent) {
		const anchor = (event.target as HTMLElement).closest('a');
		const href = anchor?.getAttribute('href');
		if (!href || !href.startsWith('/admin')) return;
		event.preventDefault();
		current = href;
	}
</script>

{#snippet banner()}
	{#if environmentBanner}
		<EnvironmentBanner
			text={environmentBanner.text}
			textLocalizations={environmentBanner.textLocalizations}
		/>
	{/if}
{/snippet}

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div onclick={intercept}>
	<AppShell
		{location}
		{scopes}
		{tenantListHref}
		currentScopeId={location.kind === 'platform' ? 'platform' : tenant}
		onscope={(option) => {
			if (option.kind === 'platform') current = '/admin/platform';
			else {
				tenant = option.id;
				if (location.kind === 'platform') current = '/admin';
			}
		}}
		account={{ name: 'Alex Morgan', email: 'admin@example.com', initials: 'AM' }}
		onsignout={() => {}}
		built={built ? (href) => built.includes(href) : undefined}
		notifications={shown}
		ondismiss={(id) => (dismissed = [...dismissed, id])}
		banner={environmentBanner ? banner : undefined}
	>
		{#key current}<PlaceholderPage {location} />{/key}
	</AppShell>
</div>
