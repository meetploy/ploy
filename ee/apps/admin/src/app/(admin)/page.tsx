import { AlertTriangle, Building2, Rocket, Users } from "lucide-react";
import Link from "next/link";

import { createServerApiClient, tryFetch } from "@/lib/server-api";

import { Card, CardContent, CardHeader, CardTitle } from "@meetploy/storybook";

import type { ReactNode } from "react";

const numberFormatter = new Intl.NumberFormat("en-US");

function StatCard({
	label,
	value,
	icon,
}: {
	label: string;
	value: number;
	icon: ReactNode;
}) {
	return (
		<Card>
			<CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
				<CardTitle className="text-muted-foreground text-sm font-medium">
					{label}
				</CardTitle>
				<span className="text-muted-foreground">{icon}</span>
			</CardHeader>
			<CardContent>
				<p className="text-3xl font-semibold tabular-nums">
					{numberFormatter.format(value)}
				</p>
			</CardContent>
		</Card>
	);
}

export default async function OverviewPage() {
	const $api = await createServerApiClient();
	const data = await tryFetch(() => $api.GET("/admin/stats"));

	return (
		<div className="mx-auto flex w-full max-w-[1600px] flex-col gap-6 px-4 py-8 md:px-8">
			<header>
				<h1 className="text-3xl font-semibold tracking-tight">Overview</h1>
				<p className="text-muted-foreground mt-1 text-sm">
					Instance-wide insights for this Ploy deployment.
				</p>
			</header>

			{data ? (
				<>
					<div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
						<StatCard
							label="Organizations"
							value={data.organizations}
							icon={<Building2 className="h-4 w-4" />}
						/>
						<StatCard
							label="Users"
							value={data.users}
							icon={<Users className="h-4 w-4" />}
						/>
						<StatCard
							label="Projects"
							value={data.projects}
							icon={<Rocket className="h-4 w-4" />}
						/>
						<StatCard
							label="Deployments"
							value={data.deployments}
							icon={<Rocket className="h-4 w-4" />}
						/>
					</div>

					{data.disabledProcesses > 0 ? (
						<div className="border-destructive/40 bg-destructive/5 flex flex-wrap items-center gap-3 rounded-lg border px-4 py-3">
							<AlertTriangle className="text-destructive h-4 w-4" />
							<p className="text-sm">
								{data.disabledProcesses} background{" "}
								{data.disabledProcesses === 1 ? "process is" : "processes are"}{" "}
								currently disabled.
							</p>
							<Link
								prefetch={true}
								href="/processes"
								className="text-sm font-medium underline underline-offset-4"
							>
								Review processes
							</Link>
						</div>
					) : null}
				</>
			) : (
				<p className="text-muted-foreground text-sm">
					Could not load instance statistics.
				</p>
			)}
		</div>
	);
}
