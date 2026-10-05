import { ArrowLeft } from "lucide-react";
import Link from "next/link";

import { VercelMigration } from "@/components/vercel/vercel-migration";

interface Props {
	params: Promise<{ orgId: string }>;
}

export default async function MigrateFromVercelPage({ params }: Props) {
	const { orgId } = await params;

	return (
		<div className="p-4 md:p-8">
			<div className="mb-8">
				<Link
					prefetch={true}
					href={`/dashboard/${orgId}/overview`}
					className="text-sm text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 mb-4"
				>
					<ArrowLeft className="w-3.5 h-3.5" />
					Back to projects
				</Link>
				<h1 className="text-2xl font-semibold">Migrate from Vercel</h1>
				<p className="text-muted-foreground mt-1 max-w-2xl">
					Pick a Vercel project and Ploy recreates it here — same GitHub
					repository, build settings, and production environment variables —
					then deploys it.
				</p>
			</div>

			<VercelMigration orgId={orgId} />
		</div>
	);
}
