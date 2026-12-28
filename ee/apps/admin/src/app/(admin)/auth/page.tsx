import { BlockedDomainsClient } from "./blocked-domains-client";
import { SignInCountsClient } from "./sign-in-counts-client";

export default function AuthSettingsPage() {
	return (
		<div className="mx-auto flex w-full max-w-[1600px] flex-col gap-6 px-4 py-8 md:px-8">
			<header>
				<h1 className="text-3xl font-semibold tracking-tight">Auth</h1>
			</header>

			<section className="flex flex-col gap-4">
				<div>
					<h2 className="text-lg font-semibold">Password sign-ins</h2>
					<p className="text-muted-foreground mt-1 text-sm">
						Ploy Auth on all projects in the last 24 hours, most failures first.
						Counting only: nobody is refused because of these numbers. Addresses
						and emails are stored as keyed hashes; the numbers of distinct ones
						are approximate.
					</p>
				</div>
				<SignInCountsClient />
			</section>

			<section className="flex flex-col gap-4">
				<div>
					<h2 className="text-lg font-semibold">Blocked sign-up domains</h2>
					<p className="text-muted-foreground mt-1 text-sm">
						Email domains Ploy Auth refuses for new sign-ups on projects that
						block disposable emails, including their subdomains. Existing
						accounts can still sign in. Changes apply within a minute.
					</p>
				</div>
				<BlockedDomainsClient />
			</section>
		</div>
	);
}
