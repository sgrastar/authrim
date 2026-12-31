<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import { expect, userEvent, within } from 'storybook/test';
	import ChoiceCards from './ChoiceCards.svelte';

	const { Story } = defineMeta({
		title: 'Patterns/Choice cards',
		component: ChoiceCards,
		tags: ['autodocs'],
		parameters: {
			docs: {
				description: {
					component:
						'One choice among a few that each need a sentence to tell apart: where to connect, what kind of app. Native radios underneath, so the arrow keys move the choice and a screen reader hears a radio group. The chosen card is ringed all round in the main colour (no coloured edge). For a plain list of short options use RadioGroup; for several at once, CheckboxGroup.'
				}
			}
		}
	});

	const where = [
		{
			value: 'out',
			label: 'Let an app or service sign in through Authrim',
			description:
				'Authrim is the identity provider. An app or a service sends its people here to sign in.',
			icon: 'arrowOut' as const
		},
		{
			value: 'in',
			label: 'Let people sign in through another provider',
			description:
				'Authrim is the relying party. People sign in with another provider, and Authrim trusts the result.',
			icon: 'arrowIn' as const
		}
	];
</script>

<Story
	name="Two ways"
	args={{ label: 'Where do you want to connect?', options: where, columns: 1 }}
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const first = canvas.getByRole('radio', { name: /^Let an app or service/ });
		await userEvent.click(first);
		await expect(first).toBeChecked();
		// The arrow keys move the choice, as in any radio group.
		await userEvent.keyboard('{ArrowDown}');
		await expect(canvas.getByRole('radio', { name: /^Let people sign in/ })).toBeChecked();
	}}
/>

<Story
	name="Three in a row"
	args={{
		label: 'What kind of app?',
		columns: 3,
		value: 'spa',
		options: [
			{ value: 'web', label: 'Web app', description: 'Keeps a secret on a server.', icon: 'globe' },
			{ value: 'spa', label: 'Single-page app', description: 'Runs in the browser.', icon: 'app' },
			{
				value: 'native',
				label: 'Native app',
				description: 'Installed on a device.',
				icon: 'deviceMobile'
			}
		]
	}}
/>

<Story
	name="One not available yet"
	args={{
		label: 'What do you want to connect?',
		options: [
			{
				value: 'oidc',
				label: 'An app that uses OpenID Connect',
				description: 'A web, single-page or native app.',
				icon: 'app'
			},
			{
				value: 'saml',
				label: 'A service that uses SAML',
				description: 'A publisher or another service.',
				icon: 'handshake'
			},
			{
				value: 'api',
				label: 'A server calling an API',
				description: 'No people involved.',
				icon: 'plug',
				badge: 'Later',
				disabled: true
			}
		]
	}}
/>

<!-- Choices of different kinds in one question: a rule between the groups, and each group starts its own row. -->
<Story
	name="In groups"
	args={{
		label: 'What do you want to add?',
		columns: 2,
		options: [
			{
				value: 'out',
				group: 'authrim',
				label: 'Sign in with Authrim',
				description: 'Authrim is the OP (the IdP in SAML).'
			},
			{
				value: 'in',
				group: 'provider',
				label: 'Sign in with another provider',
				description: 'Authrim is the RP (the SP in SAML).'
			},
			{
				value: 'social',
				group: 'provider',
				label: 'Sign in with a social account',
				description: 'People sign in with a Google, GitHub, Apple or similar account.'
			},
			{
				value: 'account',
				group: 'account',
				label: 'Sign-up and sign-in',
				description: 'What runs when people create an account or sign in.'
			}
		]
	}}
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		// The groups are for the eye only: the arrow keys still cross them as one radio group.
		await userEvent.click(canvas.getByRole('radio', { name: /^Sign in with Authrim/ }));
		await userEvent.keyboard('{ArrowDown}');
		await expect(
			canvas.getByRole('radio', { name: /^Sign in with another provider/ })
		).toBeChecked();
	}}
/>

<!-- The columns follow the room the cards have: three in a row become two, then one, so a name never runs under the mark. -->
<Story
	name="Three in a narrow place"
	args={{
		label: 'Which provider?',
		columns: 3,
		options: [
			{ value: 'google', label: 'Google', icon: 'googleLogo' },
			{ value: 'microsoft', label: 'Microsoft', icon: 'microsoftLogo' },
			{ value: 'github', label: 'GitHub', icon: 'githubLogo' }
		]
	}}
	play={async ({ canvasElement }) => {
		const box = (value: string) =>
			canvasElement
				.querySelector(`input[value="${value}"]`)!
				.closest('label')!
				.getBoundingClientRect();
		// Two fit side by side in 560px; the third starts the next row.
		await expect(Math.abs(box('google').top - box('microsoft').top)).toBeLessThan(2);
		await expect(box('github').top).toBeGreaterThan(box('google').bottom);
		// And the letters themselves stay clear of the mark's place (the name's box shrinks
		// even when its text does not, so the text is what is measured).
		for (const value of ['google', 'microsoft', 'github']) {
			const card = canvasElement.querySelector(`input[value="${value}"]`)!.closest('label')!;
			const range = document.createRange();
			range.selectNodeContents(card.querySelector('.card__name')!);
			const mark = card.querySelector('.card__mark')!.getBoundingClientRect();
			const text = range.getBoundingClientRect();
			// Either side of the mark, so the check holds right-to-left too.
			await expect(text.right <= mark.left || text.left >= mark.right).toBe(true);
		}
	}}
>
	{#snippet template(args)}
		<div style="max-width:560px"><ChoiceCards {...args} /></div>
	{/snippet}
</Story>
