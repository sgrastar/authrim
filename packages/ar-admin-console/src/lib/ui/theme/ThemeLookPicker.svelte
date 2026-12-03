<script lang="ts">
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { theme, type ThemeLook } from '#lib/ui/theme/theme.svelte.js';

	/** The three looks as a radio list, each with a swatch that previews it whatever the active theme. */
	const LOOKS: Array<{
		id: ThemeLook;
		label: 'theme.look.standard' | 'theme.look.swissGrid' | 'theme.look.frosted';
	}> = [
		{ id: 'standard', label: 'theme.look.standard' },
		{ id: 'swiss-grid', label: 'theme.look.swissGrid' },
		{ id: 'frosted', label: 'theme.look.frosted' }
	];
</script>

<div class="looks" role="radiogroup" aria-label={t('theme.look')}>
	{#each LOOKS as look (look.id)}
		<label class="look">
			<input
				type="radio"
				name="console-look"
				value={look.id}
				checked={theme.look === look.id}
				onchange={() => theme.setLook(look.id)}
			/>
			<span class="look__swatch look__swatch--{look.id}" aria-hidden="true"></span>
			<span>{t(look.label)}</span>
		</label>
	{/each}
</div>

<style>
	.look {
		display: flex;
		align-items: center;
		gap: 9px;
		padding: 7px 4px;
		border-radius: var(--radius-control);
		font-size: var(--fs-body);
		cursor: pointer;
	}

	.look:hover {
		background: var(--bg-hover);
	}

	.look input {
		margin: 0;
		accent-color: var(--primary);
	}

	/* Swatches preview each look regardless of the active theme. */
	.look__swatch {
		width: 22px;
		height: 16px;
		border: 1px solid var(--border-strong);
	}

	.look__swatch--standard {
		border-radius: 5px;
		background: linear-gradient(135deg, var(--swatch-standard-a) 50%, var(--swatch-standard-b) 50%);
	}

	.look__swatch--swiss-grid {
		border-radius: 0;
		background: linear-gradient(135deg, var(--swatch-swiss-a) 50%, var(--swatch-swiss-b) 50%);
	}

	.look__swatch--frosted {
		border-radius: 6px;
		background: linear-gradient(135deg, var(--swatch-frosted-a) 45%, var(--swatch-frosted-b));
	}
</style>
