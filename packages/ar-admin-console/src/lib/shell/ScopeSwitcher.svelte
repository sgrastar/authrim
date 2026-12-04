<script lang="ts" module>
	import type { ScopeKind } from './nav-types';

	export interface ScopeOption {
		id: string;
		kind: ScopeKind;
		name: string;
		mark: string;
		/** What state it is in, said at the row's end ("Active", "Deleted"). */
		status?: { label: string; tone: 'success' | 'neutral' | 'warning' | 'danger' | 'info' };
		/** Listed but not to be chosen (a tenant that is being deleted). */
		disabled?: boolean;
	}
</script>

<script lang="ts">
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Icon from '#lib/ui/icons/Icon.svelte';
	import Popover from '#lib/ui/patterns/Popover.svelte';
	import Badge from '#lib/ui/primitives/Badge.svelte';

	/**
	 * "What am I operating on" — the only place the scope is chosen. Options come from the
	 * administrator's role assignments, so an administrator with a single scope sees no menu.
	 */

	interface Props {
		options: readonly ScopeOption[];
		currentId: string;
		onselect: (option: ScopeOption) => void;
		/**
		 * Where the full tenant list is managed. Given only to administrators who may see the whole
		 * platform: the menu then lists it between the platform entry and the tenants.
		 */
		tenantListHref?: string;
	}

	let { options, currentId, onselect, tenantListHref }: Props = $props();

	const current = $derived(options.find((o) => o.id === currentId) ?? options[0]);
	const single = $derived(options.length < 2);
	const metaKey = (kind: ScopeKind) =>
		kind === 'platform' ? 'scope.meta.platform' : 'scope.meta.tenant';
</script>

{#snippet face(option: ScopeOption)}
	<span class="switcher__mark switcher__mark--{option.kind}" aria-hidden="true">{option.mark}</span>
	<span class="switcher__body">
		<span class="switcher__name">{option.name}</span>
		<span class="switcher__meta">{t(metaKey(option.kind))}</span>
	</span>
{/snippet}

{#if current}
	{#if single}
		<div class="switcher switcher--static">{@render face(current)}</div>
	{:else}
		<!-- The panel is start-aligned under a trigger that sits ~90px in on phones (menu button + brand),
		     so the width leaves that much room rather than the plain viewport margin. -->
		<Popover label={t('scope.switch.title')} width="min(360px, calc(100vw - 110px))">
			{#snippet trigger()}
				<span class="switcher">
					{@render face(current)}
					<span class="switcher__caret"><Icon name="caret" /></span>
				</span>
			{/snippet}
			{#snippet children({ close })}
				<p class="menu-label">{t('scope.switch.title')}</p>
				<ul class="options">
					{#each options as option, index (option.id)}
						{#if index > 0 && options[index - 1].kind !== option.kind}
							<li class="sep" aria-hidden="true"></li>
							{#if tenantListHref && options[index - 1].kind === 'platform'}
								<!-- The tenant list sits between the platform and its tenants; the popover
								     closes itself when the link is followed. -->
								<li>
									<a class="list-link" href={tenantListHref}>
										<span>{t('scope.tenantList')}</span>
										<span class="list-link__chevron"><Icon name="caretRight" /></span>
									</a>
								</li>
								<li class="sep" aria-hidden="true"></li>
							{/if}
						{/if}
						<li>
							<button
								type="button"
								class="option"
								class:is-current={option.id === current.id}
								aria-current={option.id === current.id ? 'true' : undefined}
								disabled={option.disabled}
								onclick={() => {
									close();
									if (option.id !== current.id) onselect(option);
								}}
							>
								<span class="switcher__mark switcher__mark--{option.kind}" aria-hidden="true"
									>{option.mark}</span
								>
								<span class="option__body">
									<span class="option__name" title={option.name}>{option.name}</span>
									{#if option.kind === 'platform'}
										<span class="option__hint">{t('scope.hint.platform')}</span>
									{/if}
								</span>
								<span class="option__end">
									{#if option.status}
										<Badge tone={option.status.tone} dot size="sm">{option.status.label}</Badge>
									{/if}
									<span class="option__check">
										{#if option.id === current.id}<Icon name="check" />{/if}
									</span>
								</span>
							</button>
						</li>
					{/each}
				</ul>
			{/snippet}
		</Popover>
	{/if}
{/if}

<style>
	.switcher {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
		max-width: 230px;
		padding: 5px 9px 5px 6px;
		border: 1px solid var(--border);
		border-radius: var(--radius-control);
		background: var(--bg-card);
		color: var(--text-primary);
	}

	.switcher:hover {
		background: var(--bg-subtle);
	}

	.switcher--static:hover {
		background: var(--bg-card);
	}

	.switcher__mark {
		display: grid;
		flex-shrink: 0;
		place-items: center;
		width: 22px;
		height: 22px;
		border-radius: min(5px, var(--radius-control));
		background: var(--accent-tenant);
		color: var(--on-accent);
		font-size: var(--fs-small);
		font-weight: var(--fw-bold);
	}

	.switcher__mark--platform {
		background: var(--accent-platform);
	}

	.switcher__body {
		display: flex;
		min-width: 0;
		flex-direction: column;
		line-height: var(--lh-tight);
		text-align: start;
	}

	.switcher__name {
		overflow: hidden;
		font-size: var(--fs-label);
		font-weight: var(--fw-semibold);
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.switcher__meta {
		font-size: var(--fs-overline);
		color: var(--text-muted);
	}

	.switcher__caret {
		display: inline-flex;
		margin-inline-start: auto;
		color: var(--text-muted);
		--icon-size: var(--icon-sm);
	}

	.menu-label {
		margin: 0;
		padding: 6px 8px 7px;
		font-size: var(--fs-overline);
		font-weight: var(--fw-bold);
		letter-spacing: 0.06em;
		text-transform: uppercase;
		color: var(--text-muted);
	}

	.options {
		margin: 0;
		padding: 0;
		max-height: min(420px, calc(100dvh - 120px));
		overflow-y: auto;
		overscroll-behavior: contain;
		list-style: none;
	}

	.sep {
		height: 1px;
		margin: 5px 8px;
		background: var(--border-subtle);
	}

	/* Right-aligned, as a pointer onward rather than one of the choices. */
	.list-link {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: 2px;
		padding: 7px 8px;
		border-radius: var(--radius-control);
		color: var(--text-secondary);
		font-size: var(--fs-caption);
		font-weight: var(--fw-semibold);
		text-decoration: none;
	}

	.list-link:hover {
		background: var(--bg-hover);
		color: var(--text-primary);
	}

	.list-link__chevron {
		display: inline-flex;
		--icon-size: var(--icon-sm);
	}

	.option {
		display: flex;
		align-items: center;
		gap: 9px;
		width: 100%;
		padding: 8px;
		border: 0;
		border-radius: var(--radius-control);
		background: none;
		text-align: start;
	}

	.option:hover {
		background: var(--bg-hover);
	}

	.option:disabled {
		cursor: not-allowed;
		opacity: 0.6;
	}

	.option:disabled:hover {
		background: none;
	}

	.option__body {
		flex: 1;
	}

	/* Badge and check sit in one trailing group; the check slot is always there, so every badge
	   ends at the same edge whether or not its row is the current one. */
	.option__end {
		display: inline-flex;
		flex-shrink: 0;
		align-items: center;
		gap: 8px;
		margin-inline-start: auto;
	}

	.option.is-current {
		background: var(--bg-subtle);
	}

	.option .switcher__mark {
		width: 24px;
		height: 24px;
	}

	.option__body {
		min-width: 0;
	}

	.option__name {
		display: block;
		overflow: hidden;
		font-size: var(--fs-body);
		font-weight: var(--fw-semibold);
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.option__hint {
		display: block;
		margin-top: 2px;
		font-size: var(--fs-small);
		line-height: var(--lh-snug);
		color: var(--text-muted);
	}

	.option__check {
		display: inline-flex;
		width: var(--icon-md);
		justify-content: center;
		color: var(--primary);
		--icon-size: var(--icon-md);
	}

	@media (max-width: 640px) {
		.switcher {
			max-width: 132px;
		}
		.switcher__meta {
			display: none;
		}
	}
</style>
