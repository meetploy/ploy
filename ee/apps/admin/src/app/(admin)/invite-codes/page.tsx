import { InviteCodesClient } from "./invite-codes-client";

export default function InviteCodesPage() {
	return (
		<div className="mx-auto flex w-full max-w-[1600px] flex-col gap-6 px-4 py-8 md:px-8">
			<header>
				<h1 className="text-3xl font-semibold tracking-tight">Invite codes</h1>
				<p className="text-muted-foreground mt-1 text-sm">
					Codes that let someone sign up for this instance. Each code works once
					— it is consumed by the first account that redeems it.
				</p>
			</header>

			<InviteCodesClient />
		</div>
	);
}
