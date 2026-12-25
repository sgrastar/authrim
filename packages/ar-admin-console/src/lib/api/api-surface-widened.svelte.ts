/**
 * Whether this deployment has come to serve more of the Admin API since the page was loaded
 * (see `onApiSurfaceWidened`). Parts of a page that found a route missing hid themselves and do
 * not ask again, so the page has to be loaded anew to show them: this stays true until it is.
 */
let active = $state(false);

export const apiSurfaceWidened = {
	get active(): boolean {
		return active;
	},
	/** A newer list names something the one before did not. */
	report(): void {
		active = true;
	}
};
