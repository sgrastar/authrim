<script module lang="ts">
	import { defineMeta } from '@storybook/sveltekit';
	import type { ComponentProps } from 'svelte';
	import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
	import { t } from '#lib/i18n/i18n.svelte.js';
	import Page from '#lib/ui/templates/Page.svelte';
	import AddConnection from './AddConnection.svelte';

	const { Story } = defineMeta({
		title: 'Pages/Service flows/Add connection',
		component: AddConnection,
		// UI prototype: dummy copy and dummy results, not connected to any API.
		tags: ['autodocs', 'draft'],
		parameters: {
			layout: 'fullscreen',
			docs: {
				description: {
					component:
						'Service flows → Add connection. The one place a new app, service or provider starts. It asks where to connect (which way, then what), then only what that kind cannot start without; “Continue to settings” ends the wizard and opens the connection’s service flow (see Service flow detail). All four kinds are here: an OpenID Connect app (RP) and a SAML service (SP) that sign in through Authrim, and an OpenID Connect provider (OP) and a SAML identity provider (IdP) that people sign in through. Everything is dummy: nothing is sent anywhere, “Read the metadata” and “Run the test” only pretend.'
				}
			}
		}
	});

	const next = (canvas: ReturnType<typeof within>) =>
		userEvent.click(canvas.getByRole('button', { name: t('wizard.next') }));
	const button = (canvas: ReturnType<typeof within>, name: string | RegExp) =>
		canvas.getByRole('button', { name });
	const choose = (canvas: ReturnType<typeof within>, name: RegExp) =>
		userEvent.click(canvas.getByRole('radio', { name }));

	/** A setting in the flow on the left (the overview lists some of the same names). */
	const inFlow = (root: HTMLElement, name: RegExp) =>
		within(root.querySelector<HTMLElement>('.detail__flow')!).getByRole('button', { name });

	async function openMapping(root: HTMLElement, part: 'schemas' | 'sets') {
		const label = t(part === 'schemas' ? 'sf.part.mapping-schemas' : 'sf.part.mapping-sets');
		await userEvent.click(inFlow(root, new RegExp(`^${label}`)));
		await waitFor(() =>
			expect(within(root).getByRole('heading', { name: label, level: 2 })).toBeVisible()
		);
	}

	const OUT = /^Sign in with Authrim/;
	const IN = /^Sign in with another provider/;

	/** The two questions, then the kind. */
	async function begin(canvas: ReturnType<typeof within>, way: RegExp, kind: RegExp) {
		await choose(canvas, way);
		await next(canvas);
		await choose(canvas, kind);
		await next(canvas);
	}
</script>

{#snippet frame(args: ComponentProps<typeof AddConnection>)}
	<Page>
		<AddConnection {...args} />
	</Page>
{/snippet}

<!-- Interactive locale preview without English-only play assertions. -->
<Story name="Localization preview" args={{ oncancel: fn() }}>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<!-- The way back to the list is above the heading, as on a connection's detail. -->
<Story
	name="Back to the service flows"
	args={{ oncancel: fn() }}
	play={async ({ canvasElement, args }) => {
		const canvas = within(canvasElement);
		await userEvent.click(canvas.getByRole('button', { name: 'Service flows' }));
		// Nothing was entered, so it leaves at once.
		await expect(args.oncancel).toHaveBeenCalledOnce();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<Story
	name="Where to connect"
	args={{ oncancel: fn() }}
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		// Three groups, each on a row of its own: Authrim signs in for others, others sign in
		// for Authrim (two of them, side by side), and what Authrim runs itself.
		const [out, into, social, account] = ['out', 'in', 'social', 'account'].map((v) =>
			canvasElement.querySelector(`input[value="${v}"]`)!.closest('label')!.getBoundingClientRect()
		);
		await expect(into.top).toBeGreaterThan(out.bottom);
		await expect(Math.abs(into.top - social.top)).toBeLessThan(2);
		await expect(social.left).toBeGreaterThan(into.right - 1);
		await expect(account.top).toBeGreaterThan(into.bottom);
		await expect(Math.abs(account.left - out.left)).toBeLessThan(2);
		await expect(canvasElement.querySelectorAll('.cards__rule')).toHaveLength(2);
		await expect(button(canvas, t('wizard.next'))).toBeDisabled();
		// Nothing is being set up yet, so nothing is named above the step count.
		await expect(canvasElement.querySelector('.wizard__context')).toBeNull();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<!-- Each way offers its own two kinds. -->
<Story
	name="What to connect: out"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await choose(canvas, OUT);
		await next(canvas);
		await expect(
			canvas.getByRole('radio', { name: /^An app that uses OpenID Connect/ })
		).toBeInTheDocument();
		await expect(
			canvas.getByRole('radio', { name: /^A service that uses SAML/ })
		).toBeInTheDocument();
		await expect(canvas.queryByRole('radio', { name: /^A provider that/ })).toBeNull();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<Story
	name="What to connect: in"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await choose(canvas, IN);
		await next(canvas);
		await expect(
			canvas.getByRole('radio', { name: /^A provider that uses OpenID Connect/ })
		).toBeInTheDocument();
		await expect(
			canvas.getByRole('radio', { name: /^A provider that uses SAML/ })
		).toBeInTheDocument();
		await expect(canvas.queryByRole('radio', { name: /^An app that/ })).toBeNull();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<!-- Choosing the kind adds its steps to the list, and they rise into place like the rows of the left navigation. -->
<Story
	name="Steps appear when the kind is chosen"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await choose(canvas, OUT);
		await next(canvas);
		await expect(canvasElement.querySelectorAll('.step')).toHaveLength(2);
		await expect(canvasElement.querySelectorAll('.step.is-entering')).toHaveLength(0);
		await choose(canvas, /^An app that uses OpenID Connect/);
		await waitFor(() => expect(canvasElement.querySelectorAll('.step')).toHaveLength(4));
		// Only the two that were not there before rise; the first two stay where they are.
		await expect(canvasElement.querySelectorAll('.step.is-entering')).toHaveLength(2);
		await waitFor(() =>
			expect(canvasElement.querySelectorAll('.step.is-entering')).toHaveLength(0)
		);
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<!-- From the third step on, the protocol and the role are named above the step count. -->
<Story
	name="RP: app details"
	args={{ prefill: 'rp', step: 2 }}
	play={async ({ canvasElement }) => {
		const context = canvasElement.querySelector('.wizard__context')!;
		await expect(context).toHaveTextContent('OpenID Connect (Relying Party)');
		await expect(context.nextElementSibling).toHaveTextContent('Step 3 of 4');
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<Story name="RP: sign-in method" args={{ prefill: 'rp', step: 3 }}>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<Story
	name="SP: the service’s details"
	args={{ prefill: 'sp', step: 2 }}
	play={async ({ canvasElement }) => {
		await expect(canvasElement.querySelector('.wizard__context')).toHaveTextContent(
			'SAML (Service Provider)'
		);
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<Story name="SP: attributes" args={{ prefill: 'sp', step: 3 }}>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<!-- A provider asks nothing more: choosing it is the last step, and the button is Continue to settings. -->
<Story
	name="OP: nothing more to ask"
	args={{ prefill: 'op', step: 1 }}
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(button(canvas, t('sf.wizard.finish'))).toBeEnabled();
		await expect(canvas.queryByRole('button', { name: t('wizard.next') })).toBeNull();
		await expect(canvasElement.querySelectorAll('.step')).toHaveLength(2);
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<!-- A social provider is chosen by name; nothing is asked before one is. -->
<Story
	name="Social: which provider"
	args={{ startSocial: true }}
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(await canvas.findAllByRole('radio')).toHaveLength(8);
		await expect(button(canvas, t('wizard.next'))).toBeDisabled();
		await expect(canvasElement.querySelectorAll('.step')).toHaveLength(3);
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<!-- Its details are asked in the rows of any provider; Apple signs with a key and has no secret. -->
<Story
	name="Social: the provider’s details"
	args={{ startSocial: true }}
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(await canvas.findByRole('radio', { name: 'Apple' }));
		await userEvent.click(button(canvas, t('wizard.next')));
		await expect(canvasElement.querySelector('.wizard__context')).toHaveTextContent('Apple');
		// The step comes in with a transition.
		await waitFor(() =>
			expect(
				canvas.getByRole('textbox', { name: new RegExp(`^${t('soc.f.teamId')}`) })
			).toBeVisible()
		);
		await expect(canvas.queryByLabelText(new RegExp(`^${t('sf.in.clientSecret')}`))).toBeNull();
		await expect(button(canvas, t('sf.wizard.finish'))).toBeDisabled();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<Story
	name="IdP: the provider’s details"
	args={{ prefill: 'idp', step: 2 }}
	play={async ({ canvasElement }) => {
		await expect(canvasElement.querySelector('.wizard__context')).toHaveTextContent(
			'SAML (Identity Provider)'
		);
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<!-- Leaving with answers in the wizard says what is lost. -->
<Story
	name="Cancel asks before discarding"
	args={{ oncancel: fn() }}
	play={async ({ canvasElement, args }) => {
		const canvas = within(canvasElement);
		await choose(canvas, OUT);
		await userEvent.click(button(canvas, t('common.cancel')));
		const dialog = within(await within(document.body).findByRole('dialog'));
		await expect(dialog.getByText(/will be lost/)).toBeInTheDocument();
		await expect(args.oncancel).not.toHaveBeenCalled();
		// Keep editing: the answers are still there.
		await userEvent.click(dialog.getByRole('button', { name: 'Keep editing' }));
		await waitFor(() => expect(within(document.body).queryByRole('dialog')).toBeNull());
		await expect(canvas.getByRole('radio', { name: OUT })).toBeChecked();
		// Discard: the wizard is left.
		await userEvent.click(button(canvas, t('common.cancel')));
		await userEvent.click(
			within(await within(document.body).findByRole('dialog')).getByRole('button', {
				name: 'Discard'
			})
		);
		await expect(args.oncancel).toHaveBeenCalled();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<Story
	name="Cancel with nothing entered"
	args={{ oncancel: fn() }}
	play={async ({ canvasElement, args }) => {
		const canvas = within(canvasElement);
		await userEvent.click(button(canvas, t('common.cancel')));
		await expect(args.oncancel).toHaveBeenCalled();
		await expect(within(document.body).queryByRole('dialog')).toBeNull();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<!-- A read that was started for an address that has since changed must not count for the new one. -->
<Story
	name="A read for an address that changed is dropped"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await begin(canvas, OUT, /^A service that uses SAML/);
		const address = canvas.getByRole('textbox', { name: 'Metadata address' });
		await userEvent.type(address, 'https://hr.example/saml/metadata');
		await userEvent.click(button(canvas, 'Read the metadata'));
		// Before the read finishes, the address is changed.
		await userEvent.type(address, '-2');
		await new Promise((resolve) => setTimeout(resolve, 800));
		// The new address was not read, so the step is not complete.
		await expect(canvas.queryByText('What was found')).toBeNull();
		await expect(button(canvas, t('wizard.next'))).toBeDisabled();
		await userEvent.click(button(canvas, 'Read the metadata'));
		await expect(await canvas.findByText('What was found')).toBeInTheDocument();
		await expect(button(canvas, t('wizard.next'))).toBeEnabled();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<!-- Whole flows: the wizard from the first question to Continue to settings, which opens the overview of the service flow. -->
<Story
	name="Whole flow: RP"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await begin(canvas, OUT, /^An app that uses OpenID Connect/);
		// Only a name is wanted; the app type is a card, and the redirect URIs are not asked here.
		await expect(canvas.queryByText('Redirect URIs')).toBeNull();
		await expect(button(canvas, t('wizard.next'))).toBeDisabled();
		await userEvent.type(canvas.getByRole('textbox', { name: 'Name' }), 'Employee portal');
		await userEvent.selectOptions(canvas.getByRole('combobox', { name: 'App type' }), 'spa');
		await next(canvas);
		// A single-page app cannot keep a secret: only “None” is open.
		const method = canvas.getByRole('combobox', { name: /How the app proves who it is/ });
		await expect(method).toHaveValue('none');
		await expect(
			within(method).getByRole('option', { name: /^Client secret, in the header/ })
		).toBeDisabled();
		// The last step ends in Continue to settings, not Add.
		await expect(canvas.queryByRole('button', { name: /Add connection/ })).toBeNull();
		await userEvent.click(button(canvas, t('sf.wizard.finish')));
		// The service flow opens on its general settings (there is no overview).
		await expect(
			await canvas.findByRole('heading', { name: 'General settings' })
		).toBeInTheDocument();
		const title = canvas.getByRole('heading', { name: 'Employee portal', level: 1 });
		await expect(title).toBeInTheDocument();
		// The wizard is gone, so focus goes to the title instead of dropping to the page.
		await waitFor(() => expect(title).toHaveFocus());
		// The redirect URIs are entered in the general settings.
		await userEvent.click(button(canvas, 'Add redirect URI'));
		await userEvent.type(
			canvas.getByRole('textbox', { name: /Redirect URIs/ }),
			'https://reading.example.com/cb'
		);
		// An app gets what its mapping gives it: the mapping is required.
		await openMapping(canvasElement, 'schemas');
		await userEvent.selectOptions(
			await canvas.findByRole('combobox', { name: 'Input schema' }),
			'authrim'
		);
		await userEvent.selectOptions(
			canvas.getByRole('combobox', { name: 'Output schema' }),
			'standard'
		);
		await openMapping(canvasElement, 'sets');
		await userEvent.selectOptions(
			await canvas.findByRole('combobox', { name: 'Mapping' }),
			'tenant-default'
		);
		// Activating is at the end of the general settings: Save, then activate.
		await userEvent.click(canvas.getAllByRole('button', { name: 'General settings' })[0]);
		await waitFor(() =>
			expect(canvas.getByRole('heading', { name: 'General settings' })).toBeVisible()
		);
		await userEvent.click(button(canvas, 'Save changes'));
		await waitFor(() => expect(button(canvas, 'Activate')).toBeEnabled());
		await userEvent.click(button(canvas, 'Activate'));
		await expect(await canvas.findByText(/This connection is active/)).toBeInTheDocument();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<Story
	name="Whole flow: SP"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await begin(canvas, OUT, /^A service that uses SAML/);
		await userEvent.type(
			canvas.getByRole('textbox', { name: 'Metadata address' }),
			'https://hr.example/saml/metadata'
		);
		await expect(button(canvas, t('wizard.next'))).toBeDisabled();
		await userEvent.click(button(canvas, 'Read the metadata'));
		await expect(await canvas.findByText('What was found')).toBeInTheDocument();
		await next(canvas);
		// The wizard stops at the attributes: no test, and nothing to give the service yet.
		await expect(canvas.queryByText('Test the connection')).toBeNull();
		await expect(canvas.queryByText('Your details for them')).toBeNull();
		await userEvent.click(button(canvas, t('sf.wizard.finish')));
		// A service has no overview: it opens on its general settings, the test among them.
		await expect(
			await canvas.findByRole('heading', { name: 'General settings' })
		).toBeInTheDocument();
		await expect(canvas.queryByRole('heading', { level: 2, name: 'Overview' })).toBeNull();
		await expect(canvas.getByRole('heading', { level: 1, name: 'hr.example' })).toBeInTheDocument();
		// What is left: copy values for the service (a frame below the general settings), then run the test.
		await expect(
			canvas.getByRole('heading', { level: 2, name: 'Your details for them' })
		).toBeInTheDocument();
		await expect(canvas.getAllByRole('button', { name: /^Copy / }).length).toBeGreaterThan(2);
		// Nothing to switch on: the values are copied, and the test shows whether it worked. (The
		// connection settings below have switches of their own, in closed sections.)
		await expect(
			canvas.queryAllByRole('switch').filter((el) => !el.closest('.detail__settings'))
		).toHaveLength(0);
		// The test is a general setting, not a step of the flow, and it asks nothing to go on.
		await expect(
			within(canvasElement.querySelector<HTMLElement>('.detail__flow')!).queryByRole('button', {
				name: /^Test the connection/
			})
		).toBeNull();
		await expect(canvas.queryByText(/To go on, run the test/)).toBeNull();
		await userEvent.click(button(canvas, 'Run the test'));
		await expect(await canvas.findByRole('list', { name: 'Test results' })).toBeInTheDocument();
		// A service cannot work without a mapping set: it is a setting of the flow from the start.
		await openMapping(canvasElement, 'schemas');
		await userEvent.selectOptions(
			await canvas.findByRole('combobox', { name: 'Input schema' }),
			'authrim'
		);
		await userEvent.selectOptions(
			canvas.getByRole('combobox', { name: 'Output schema' }),
			'standard'
		);
		await openMapping(canvasElement, 'sets');
		await userEvent.selectOptions(
			await canvas.findByRole('combobox', { name: 'Mapping' }),
			'tenant-default'
		);
		// No "Review and activate" step in a service's flow.
		await expect(
			within(canvasElement.querySelector<HTMLElement>('.detail__flow')!).queryByRole('button', {
				name: /^Review and activate/
			})
		).toBeNull();
		// It is put into service under its test, in the general settings: Save, then activate.
		await userEvent.click(canvas.getAllByRole('button', { name: 'General settings' })[0]);
		await waitFor(() =>
			expect(canvas.getByRole('heading', { name: 'General settings' })).toBeVisible()
		);
		await expect(button(canvas, 'Activate')).toBeDisabled();
		await userEvent.click(button(canvas, 'Save changes'));
		await waitFor(() => expect(button(canvas, 'Activate')).toBeEnabled());
		await userEvent.click(button(canvas, 'Activate'));
		await expect(await canvas.findByText(/This connection is active/)).toBeInTheDocument();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<Story
	name="Whole flow: OP"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await choose(canvas, IN);
		await next(canvas);
		await choose(canvas, /^A provider that uses OpenID Connect/);
		// Nothing more is asked of a provider: Continue to settings is open as soon as it is chosen.
		await userEvent.click(button(canvas, t('sf.wizard.finish')));
		await expect(
			await canvas.findByRole('heading', { level: 1, name: 'New provider' })
		).toBeInTheDocument();
		// It opens on its general settings: its details first, then the test and activating.
		await expect(canvas.getByRole('heading', { name: 'General settings' })).toBeInTheDocument();
		await userEvent.type(canvas.getByRole('textbox', { name: 'Name' }), 'Acme Directory');
		await userEvent.type(
			canvas.getByRole('textbox', { name: 'Issuer address' }),
			'https://login.acme.example'
		);
		await userEvent.click(button(canvas, 'Read the configuration'));
		await expect(await canvas.findByText('What was found')).toBeInTheDocument();
		await userEvent.type(canvas.getByRole('textbox', { name: 'Client ID' }), 'authrim-acme');
		await userEvent.type(canvas.getByLabelText('Client secret', { selector: 'input' }), 'a-secret');
		await expect(
			canvas.getByRole('heading', { level: 1, name: 'Acme Directory' })
		).toBeInTheDocument();
		// Matching people has a sensible choice already; Authrim gives the provider a redirect address.
		await userEvent.click(inFlow(canvasElement, /^Matching people/));
		await expect(
			canvas.getByRole('radio', { name: /^Link automatically by verified email/ })
		).toBeChecked();
		// What Authrim gives the provider is below the general settings, not a step of the flow.
		await userEvent.click(
			within(canvasElement.querySelector<HTMLElement>('.detail__panel')!).getByRole('button', {
				name: 'General settings'
			})
		);
		await expect(canvas.getByText('Redirect URI')).toBeInTheDocument();
		// What the provider sends is the mapping's to take: it is required.
		await openMapping(canvasElement, 'schemas');
		await userEvent.selectOptions(
			await canvas.findByRole('combobox', { name: 'Input schema' }),
			'standard'
		);
		await userEvent.selectOptions(
			canvas.getByRole('combobox', { name: 'Output schema' }),
			'authrim'
		);
		await openMapping(canvasElement, 'sets');
		await userEvent.selectOptions(
			await canvas.findByRole('combobox', { name: 'Mapping' }),
			'tenant-default'
		);
		await userEvent.click(canvas.getAllByRole('button', { name: 'General settings' })[0]);
		await waitFor(() =>
			expect(canvas.getByRole('heading', { name: 'General settings' })).toBeVisible()
		);
		// Activating waits for the test, which is right above it.
		await expect(button(canvas, 'Activate')).toBeDisabled();
		await userEvent.click(button(canvas, 'Run the test'));
		await expect(await canvas.findByRole('list', { name: 'Test results' })).toBeInTheDocument();
		// Only what is saved is put into service: Save, then activate.
		await userEvent.click(button(canvas, 'Save changes'));
		await waitFor(() => expect(button(canvas, 'Activate')).toBeEnabled());
		await userEvent.click(button(canvas, 'Activate'));
		await expect(await canvas.findByText(/This connection is active/)).toBeInTheDocument();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<Story
	name="Whole flow: IdP"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await begin(canvas, IN, /^A provider that uses SAML/);
		await userEvent.type(canvas.getByRole('textbox', { name: 'Name' }), 'Corporate sign-in');
		await userEvent.type(
			canvas.getByRole('textbox', { name: 'Metadata address' }),
			'https://idp.corp.example/saml/metadata'
		);
		await userEvent.click(button(canvas, 'Read the metadata'));
		await expect(await canvas.findByText('What was found')).toBeInTheDocument();
		// The provider's details are the last thing asked: no matching of people, no test.
		await expect(canvas.queryByText('Matching people')).toBeNull();
		await expect(canvas.queryByText('Test the connection')).toBeNull();
		await userEvent.click(button(canvas, t('sf.wizard.finish')));
		await expect(
			await canvas.findByRole('heading', { level: 1, name: 'Corporate sign-in' })
		).toBeInTheDocument();
		await userEvent.click(inFlow(canvasElement, /^Matching people/));
		await expect(
			canvas.getByRole('radio', { name: /^Link automatically by verified email/ })
		).toBeChecked();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<Story
	name="Going back keeps the answers"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await begin(canvas, OUT, /^A service that uses SAML/);
		await userEvent.click(button(canvas, t('wizard.back')));
		await expect(canvas.getByRole('radio', { name: /^A service that uses SAML/ })).toBeChecked();
		// Changing the way drops a kind that does not go with it.
		await userEvent.click(button(canvas, t('wizard.back')));
		await choose(canvas, IN);
		await next(canvas);
		await expect(
			canvas.getByRole('radio', { name: /^A provider that uses SAML/ })
		).not.toBeChecked();
		await expect(canvas.queryByRole('radio', { name: /^A service that uses SAML/ })).toBeNull();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<!-- The wizard follows the console's language: here Japanese, from the first step to the settings. -->
<Story
	name="In Japanese"
	globals={{ locale: 'ja' }}
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(
			canvas.getByRole('heading', { level: 1, name: 'サービスフローの追加' })
		).toBeInTheDocument();
		await expect(canvas.getAllByText('追加するもの').length).toBeGreaterThan(0);
		await expect(canvas.getAllByText('種類').length).toBeGreaterThan(0);
		await expect(canvas.getByText('種類を選ぶと、残りの手順が表示されます。')).toBeInTheDocument();
		await choose(canvas, /^Authrim でサインイン/);
		await next(canvas);
		await choose(canvas, /^OpenID Connect を使うアプリ/);
		// The kind's own steps appear, in Japanese too.
		await waitFor(() => expect(canvas.getAllByText('アプリの情報').length).toBeGreaterThan(0));
		await expect(canvas.getAllByText('サインイン方法').length).toBeGreaterThan(0);
		await next(canvas);
		await expect(canvasElement.querySelector('.wizard__context')).toHaveTextContent(
			'OpenID Connect（RP）'
		);
		await userEvent.type(canvas.getByRole('textbox', { name: '名称' }), 'Employee portal');
		await next(canvas);
		await userEvent.click(button(canvas, '設定に進む'));
		await expect(await canvas.findByRole('heading', { name: '一般設定' })).toBeInTheDocument();
		await expect(canvas.getByRole('heading', { name: '接続詳細設定' })).toBeInTheDocument();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<!-- Sign-up and sign-in are in the wizard too: the first question has a third answer, and the flow only needs a name and a place to start. -->
<Story
	name="Sign-up: name and where it is used"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(
			canvas.getByRole('heading', { name: 'Add service flow', level: 1 })
		).toBeInTheDocument();
		await choose(canvas, /^Sign-up and sign-in/);
		await next(canvas);
		await expect(canvas.getByRole('radio', { name: /^Sign-up/ })).toBeInTheDocument();
		await expect(button(canvas, t('wizard.next'))).toBeDisabled();
		await choose(canvas, /^Sign-up/);
		await next(canvas);
		// Just the fields: no lead or note around them.
		await expect(canvas.queryByText(/With a single login screen, one sign-up flow/)).toBeNull();
		// A name and a place are what it cannot start without.
		await expect(button(canvas, 'Continue to settings')).toBeDisabled();
		await userEvent.type(
			canvas.getByRole('textbox', { name: /Service flow name/ }),
			'Partner portal'
		);
		await userEvent.selectOptions(
			canvas.getByRole('combobox', { name: /Where it is used/ }),
			'other-ui'
		);
		await waitFor(() => expect(button(canvas, 'Continue to settings')).toBeEnabled());
		// On to the flow: its flow-wide settings start with their values, as any new sign-up does.
		await userEvent.click(button(canvas, 'Continue to settings'));
		await expect(
			await canvas.findByRole('combobox', { name: /When the email address is already registered/ })
		).toHaveValue('mail');
		await expect(canvas.getByRole('textbox', { name: /Service flow name/ })).toHaveValue(
			'Partner portal'
		);
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<!-- It ends where a connection does: on the flow, with what is still required marked. -->
<Story
	name="Sign-in: continues to the flow"
	args={{ prefillAccount: 'login', step: 2 }}
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await userEvent.click(button(canvas, 'Continue to settings'));
		await expect(
			await canvas.findByRole('heading', { name: 'Partner portal sign-in', level: 1 })
		).toBeInTheDocument();
		// What the wizard asked is done; the rest starts from the tenant's own.
		await expect(canvas.getByRole('textbox', { name: /Service flow name/ })).toHaveValue(
			'Partner portal sign-in'
		);
		await expect(inFlow(canvasElement, /^Establishing the session Configured/)).toBeInTheDocument();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<!-- Syncing users is the fourth answer, with its own kinds: SCIM received, SCIM sent, a CSV import. -->
<Story
	name="Sync users: a CSV import"
	play={async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await choose(canvas, /^Sync users/);
		await next(canvas);
		await expect(canvas.getByRole('radio', { name: /^Receive over SCIM/ })).toBeInTheDocument();
		// Sending over SCIM is defined but not offered yet.
		await expect(canvas.queryByRole('radio', { name: /^Send over SCIM/ })).toBeNull();
		await choose(canvas, /^Import a CSV/);
		await next(canvas);
		await expect(button(canvas, 'Continue to settings')).toBeDisabled();
		await userEvent.type(
			canvas.getByRole('textbox', { name: /Service flow name/ }),
			'Monthly import'
		);
		await userEvent.type(
			canvas.getByRole('textbox', { name: /Name of the other system/ }),
			'HR export'
		);
		await waitFor(() => expect(button(canvas, 'Continue to settings')).toBeEnabled());
		await userEvent.click(button(canvas, 'Continue to settings'));
		await expect(
			await canvas.findByRole('heading', { name: 'Monthly import', level: 1 })
		).toBeInTheDocument();
		// What is still required is marked in the flow, and the run waits for it.
		await expect(inFlow(canvasElement, /^File format.*Required.*Not set yet/)).toBeInTheDocument();
		await expect(canvas.getByRole('button', { name: 'Run now' })).toBeDisabled();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>

<!-- No save bar in the wizard: nothing is saved until "Continue to settings". On the flow it rises with the first change. -->
<Story
	name="Save bar: not in the wizard, asks before going back"
	args={{ prefillAccount: 'login', step: 2, ondone: fn() }}
	play={async ({ canvasElement, args }) => {
		const canvas = within(canvasElement);
		await expect(canvasElement.querySelector('.save-bar')).toBeNull();
		await userEvent.click(button(canvas, t('sf.wizard.finish')));
		const bar = () => canvasElement.querySelector<HTMLElement>('.save-bar')!;
		await waitFor(() => expect(bar()).not.toBeNull());
		await expect(bar()).not.toHaveClass('is-shown');
		// A change raises the bar; going back then asks first.
		await userEvent.type(canvas.getByRole('textbox', { name: /Service flow name/ }), ' 2');
		await waitFor(() => expect(bar()).toHaveClass('is-shown'));
		await userEvent.click(canvas.getByRole('button', { name: 'Service flows' }));
		const dialog = await within(document.body).findByRole('dialog');
		await expect(within(dialog).getByText('You have unsaved changes')).toBeInTheDocument();
		await userEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
		await waitFor(() => expect(within(document.body).queryByRole('dialog')).toBeNull());
		await expect(args.ondone).not.toHaveBeenCalled();
		await userEvent.click(canvas.getByRole('button', { name: 'Service flows' }));
		await userEvent.click(
			await within(document.body).findByRole('button', { name: 'Discard and go back' })
		);
		await expect(args.ondone).toHaveBeenCalledOnce();
	}}
>
	{#snippet template(args)}{@render frame(args)}{/snippet}
</Story>
