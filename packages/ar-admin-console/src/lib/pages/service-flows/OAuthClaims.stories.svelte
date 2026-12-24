<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect } from 'storybook/test';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import OAuthClaims from './OAuthClaims.svelte';
	import { claimsOf } from './op-provider';

	const { Story } = defineMeta({
		component: OAuthClaims,
		tags: ['autodocs']
	});
	const userId = new RegExp(`^${t('soc.f.subjectClaim')}`);
</script>

<!-- A claim the console has no name for (here "profile") is listed by its own. -->
<Story
	name="Fields of a provider"
	args={{
		claims: claimsOf({ sub: 'id', name: 'name', picture: 'avatar_url', profile: 'html_url' }),
		savedUserId: 'id'
	}}
	play={async ({ canvas }) => {
		await expect(canvas.getByRole('textbox', { name: userId })).toHaveValue('id');
		await expect(canvas.getByRole('textbox', { name: 'profile' })).toHaveValue('html_url');
		await expect(canvas.queryByText(t('sf.oauth.userIdChanged'))).toBeNull();
	}}
/>

<Story
	name="User ID changed"
	args={{ claims: claimsOf({ sub: 'id' }), savedUserId: 'id' }}
	play={async ({ canvas, userEvent }) => {
		await userEvent.type(canvas.getByRole('textbox', { name: userId }), '_new');
		await expect(canvas.getByText(t('sf.oauth.userIdChanged'))).toBeVisible();
	}}
/>
