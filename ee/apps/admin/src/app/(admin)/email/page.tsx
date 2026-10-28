import { EmailAccessClient } from "./email-access-client";

export default function EmailAccessPage() {
	return (
		<div className="mx-auto flex w-full max-w-[1600px] flex-col gap-6 px-4 py-8 md:px-8">
			<header>
				<h1 className="text-3xl font-semibold tracking-tight">Email access</h1>
				<p className="text-muted-foreground mt-1 text-sm">
					Organizations asking to send email. Approving provisions their
					ploy.email sending domain and sets the daily limit per project.
				</p>
			</header>

			<EmailAccessClient />
		</div>
	);
}
