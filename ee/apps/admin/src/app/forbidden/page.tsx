import Link from "next/link";

import { Button } from "@meetploy/storybook";

export default function ForbiddenPage() {
	return (
		<div className="flex h-screen w-full flex-col items-center justify-center gap-4 px-4 text-center">
			<h1 className="text-3xl font-semibold tracking-tight">
				Admin access required
			</h1>
			<p className="text-muted-foreground max-w-md text-sm">
				This account is not an instance admin. Admins are configured through the
				<code className="mx-1 font-mono text-xs">ADMIN_FULL_ACCESS_EMAILS</code>
				environment variable on the API.
			</p>
			<Button variant="outline" render={<Link prefetch={true} href="/login" />}>
				Sign in with a different account
			</Button>
		</div>
	);
}
