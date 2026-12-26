<script lang="ts">
	import { t } from '#lib/i18n/i18n.svelte.js';
	import { SCALE_REGIONS, type ScaleRegion } from './platform-scale-model';
	import { MAP_PLACES, mapPoint, type WorldMap } from './world-map-places';

	/**
	 * The regions on a world map: the chosen ones stand out, with places where their data can be
	 * kept. Clicking a region asks to choose it or take it away. The same can be done with the
	 * checkboxes next to the map, so the map is one picture to assistive technology.
	 */
	interface Props {
		/** The regions that hold data. */
		chosen: readonly string[];
		/** Whether a click on this region may change it. */
		canToggle?: (region: ScaleRegion) => boolean;
		ontoggle?: (region: ScaleRegion) => void;
	}

	let { chosen, canToggle = () => false, ontoggle }: Props = $props();
	const id = $props.id();

	/** The outlines are loaded apart from the page, when the map is shown. */
	let map = $state<WorldMap>();
	$effect(() => {
		let gone = false;
		void import('./world-map.json').then(
			(loaded) => {
				if (!gone) map = loaded.default;
			},
			// Without the outlines there is no map; the checkboxes do everything it does.
			() => undefined
		);
		return () => {
			gone = true;
		};
	});

	const name = (region: ScaleRegion) => t(`psc.region.name.${region}`);
	const label = $derived(
		t('psc.map.label', {
			regions: SCALE_REGIONS.filter((region) => chosen.includes(region))
				.map(name)
				.join(', ')
		})
	);
	/** What the dots say, in words: the places of each region that has any. */
	const places = $derived(
		SCALE_REGIONS.map((region) => ({
			region,
			cities: MAP_PLACES.filter((place) => place.region === region).map((place) => place.city)
		}))
			.filter((row) => row.cities.length > 0)
			.map((row) => `${name(row.region)}: ${row.cities.join(', ')}`)
			.join('. ')
	);
</script>

<figure class="map">
	<svg
		viewBox="0 0 {map?.width ?? 1000} {map?.height ?? 392}"
		role="img"
		aria-label={label}
		aria-describedby="{id}-places"
		data-ready={map ? '' : undefined}
	>
		<desc id="{id}-places">{t('psc.map.places', { places })}</desc>
		{#if map}
			{#each SCALE_REGIONS as region (region)}
				{@const open = canToggle(region)}
				<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
				<path
					class="land"
					class:land--chosen={chosen.includes(region)}
					class:land--open={open}
					d={map.paths[region]}
					data-region={region}
					onclick={open ? () => ontoggle?.(region) : undefined}
				>
					<title>{name(region)}</title>
				</path>
			{/each}
			{#each MAP_PLACES as place (place.city)}
				{@const at = mapPoint(map, place.lon, place.lat)}
				{@const on = chosen.includes(place.region)}
				<circle class="place" class:place--chosen={on} cx={at.x} cy={at.y} r={on ? 4 : 2.5} />
			{/each}
		{/if}
	</svg>
	<figcaption class="legend">
		<span class="key"><span class="swatch" aria-hidden="true"></span>{t('psc.map.chosen')}</span>
		<span class="key"><span class="dot" aria-hidden="true"></span>{t('psc.map.place')}</span>
	</figcaption>
</figure>

<style>
	.map {
		display: grid;
		gap: 8px;
		margin: 0;
	}

	svg {
		display: block;
		width: 100%;
		height: auto;
		border: 1px solid var(--border-subtle);
		border-radius: var(--radius-control);
		background: var(--bg-subtle);
	}

	.land {
		fill: var(--bg-card);
		stroke: var(--border-strong);
		stroke-width: 0.5;
		stroke-linejoin: round;
		vector-effect: non-scaling-stroke;
	}

	.land--chosen {
		fill: color-mix(in srgb, var(--primary) 30%, var(--bg-card));
		stroke: color-mix(in srgb, var(--primary) 70%, var(--bg-card));
	}

	.land--open {
		cursor: pointer;
	}

	.land--open:hover {
		fill: var(--bg-hover);
	}

	.land--chosen.land--open:hover {
		fill: color-mix(in srgb, var(--primary) 42%, var(--bg-card));
	}

	.place {
		fill: var(--text-muted);
		stroke: var(--bg-card);
		stroke-width: 1;
		vector-effect: non-scaling-stroke;
		pointer-events: none;
	}

	.place--chosen {
		fill: var(--primary);
	}

	.legend {
		display: flex;
		flex-wrap: wrap;
		gap: 4px var(--space-columns);
		font-size: var(--fs-label);
		color: var(--text-secondary);
	}

	.key {
		display: inline-flex;
		align-items: center;
		gap: 6px;
	}

	.swatch {
		width: 14px;
		height: 10px;
		border: 1px solid color-mix(in srgb, var(--primary) 70%, var(--bg-card));
		border-radius: 2px;
		background: color-mix(in srgb, var(--primary) 30%, var(--bg-card));
	}

	.dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--primary);
	}

	@media (prefers-reduced-motion: no-preference) {
		.land {
			transition: fill 0.15s;
		}
	}
</style>
