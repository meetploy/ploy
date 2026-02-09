/**
 * Plugin interface for API route extensions.
 *
 * Plugins can register additional routes on the Hono app.
 * This is used for features like custom domains, organization domains,
 * and DNS record management.
 */
export interface ApiRoutesPlugin {
	/**
	 * Unique name for this plugin (for logging/debugging)
	 */
	name: string;

	/**
	 * Register routes on the Hono app.
	 * The app is already authenticated - all routes require auth.
	 *
	 * @param app - The Hono app to register routes on
	 */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	register(app: any): void;
}
