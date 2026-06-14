import { useQuery } from "@tanstack/react-query";
import { Activity, Boxes, Moon, Pause, TerminalSquare } from "lucide-react";

import {
	EmptyState,
	LoadingState,
	MetricCard,
	PageHeader,
	TruncatedId,
} from "@/components/shared";
import {
	isSandboxActive,
	SandboxStatusBadge,
} from "@/components/status-badges";
import { fetchSandboxes, type SandboxItem } from "@/lib/api";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@meetploy/storybook";

function SandboxMetrics({
	sandboxes,
	isLoading,
}: {
	sandboxes: SandboxItem[] | undefined;
	isLoading: boolean;
}) {
	const total = sandboxes?.length ?? 0;
	const active =
		sandboxes?.filter((s) => isSandboxActive(s.status, s.lastActiveAt))
			.length ?? 0;
	const idle =
		sandboxes?.filter(
			(s) =>
				s.status === "running" && !isSandboxActive(s.status, s.lastActiveAt),
		).length ?? 0;
	const sleeping =
		sandboxes?.filter((s) => s.status === "sleeping").length ?? 0;
	const sessions = sandboxes?.reduce((sum, s) => sum + s.sessionCount, 0) ?? 0;

	return (
		<div className="grid gap-4 md:grid-cols-5">
			<MetricCard
				title="Sandboxes"
				value={total}
				icon={<Boxes className="h-4 w-4 text-muted-foreground" />}
				isLoading={isLoading}
			/>
			<MetricCard
				title="Active"
				value={active}
				icon={<Activity className="h-4 w-4 text-green-500" />}
				isLoading={isLoading}
			/>
			<MetricCard
				title="Idle"
				value={idle}
				icon={<Pause className="h-4 w-4 text-muted-foreground" />}
				isLoading={isLoading}
			/>
			<MetricCard
				title="Sleeping"
				value={sleeping}
				icon={<Moon className="h-4 w-4 text-orange-500" />}
				isLoading={isLoading}
			/>
			<MetricCard
				title="Sessions"
				value={sessions}
				icon={<TerminalSquare className="h-4 w-4 text-muted-foreground" />}
				isLoading={isLoading}
			/>
		</div>
	);
}

function SandboxesTable({
	sandboxes,
	isLoading,
}: {
	sandboxes: SandboxItem[] | undefined;
	isLoading: boolean;
}) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>Sandboxes</CardTitle>
				<CardDescription>
					Live sandbox instances launched via env.&lt;binding&gt;.get(id)
					(auto-refreshes every 5 seconds)
				</CardDescription>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<LoadingState />
				) : !sandboxes?.length ? (
					<EmptyState>
						No sandboxes yet — call env.&lt;binding&gt;.get(id) from your worker
						to launch one
					</EmptyState>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>ID</TableHead>
								<TableHead>Status</TableHead>
								<TableHead>Image</TableHead>
								<TableHead>Sessions</TableHead>
								<TableHead>Container</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{sandboxes.map((sandbox) => (
								<TableRow key={sandbox.id}>
									<TableCell className="font-mono text-xs">
										{sandbox.externalId}
									</TableCell>
									<TableCell>
										<SandboxStatusBadge
											status={sandbox.status}
											lastActiveAt={sandbox.lastActiveAt}
										/>
									</TableCell>
									<TableCell className="font-mono text-xs">
										{sandbox.image}
									</TableCell>
									<TableCell>{sandbox.sessionCount}</TableCell>
									<TableCell>
										{sandbox.containerId ? (
											<TruncatedId id={sandbox.containerId} />
										) : (
											<span className="text-muted-foreground">—</span>
										)}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}
			</CardContent>
		</Card>
	);
}

export function SandboxesPage() {
	const { data, isLoading } = useQuery({
		queryKey: ["sandboxes"],
		queryFn: fetchSandboxes,
		refetchInterval: 5000,
	});

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<PageHeader title="Sandboxes" />
				<SandboxMetrics sandboxes={data?.sandboxes} isLoading={isLoading} />
				<SandboxesTable sandboxes={data?.sandboxes} isLoading={isLoading} />
			</div>
		</div>
	);
}
