import { BlockedDomainsClient } from "./blocked-domains-client";

export default function AuthSettingsPage() {
	return (
		<div className="mx-auto flex w-full max-w-[1600px] flex-col gap-6 px-4 py-8 md:px-8">
			<header>
				<h1 className="text-3xl font-semibold tracking-tight">Auth</h1>
				<p className="text-muted-foreground mt-1 text-sm">
					Email domains Ploy Auth refuses for new sign-ups on projects that
					block disposable emails, including their subdomains. Existing accounts
					can still sign in. Changes apply within a minute.
				</p>
			</header>

			<BlockedDomainsClient />
		</div>
	);
}
