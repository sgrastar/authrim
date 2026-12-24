<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect } from 'storybook/test';
	import { persona } from '#lib/access/personas.js';
	import {
		BLOCKED_ROLLOUT,
		SAMPLE_FINDINGS,
		createFakePlatformReleases
	} from '#lib/api/fake/platform-releases-fake.js';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import ReleasesPage from './ReleasesPage.svelte';

	const { Story } = defineMeta({
		component: ReleasesPage,
		tags: ['autodocs'],
		parameters: { layout: 'fullscreen' },
		args: { client: createFakePlatformReleases(), access: persona('platform').access }
	});
</script>

<!-- No release under way and nothing unexpected at the provider: the usual state. -->
<Story
	name="Idle"
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('pinf.rel.phase.idle'))).toBeInTheDocument();
		await expect(await canvas.findByText(t('pinf.drift.empty'))).toBeInTheDocument();
	}}
/>

<!-- A release stopped on one database: changes are paused, and the database is named. -->
<Story
	name="Blocked"
	args={{
		client: createFakePlatformReleases({ rollout: BLOCKED_ROLLOUT, findings: SAMPLE_FINDINGS })
	}}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText('core-shard-03')).toBeInTheDocument();
		await expect(canvas.getByText(t('pinf.rel.paused'))).toBeInTheDocument();
		await expect(await canvas.findByText('demo-old-router')).toBeInTheDocument();
	}}
/>

<!-- One half can fail on its own; the other still shows. -->
<Story
	name="Error"
	exportName="ErrorState"
	args={{ client: createFakePlatformReleases({ failRollout: 503 }) }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('pinf.rel.loadFailed'))).toBeInTheDocument();
		await expect(await canvas.findByText(t('pinf.drift.empty'))).toBeInTheDocument();
	}}
/>

<Story name="Loading" args={{ client: createFakePlatformReleases({ hang: true }) }} />

<!-- Platform administrators only. -->
<Story
	name="No Access"
	args={{ access: persona('tenant').access }}
	play={async ({ canvas }) => {
		await expect(await canvas.findByText(t('access.none.title'))).toBeInTheDocument();
	}}
/>
