"use client";

import { AlertTriangle, Loader2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useApi } from "@/lib/fetch-client";

import {
	Badge,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Skeleton,
	Switch,
} from "@meetploy/storybook";

export function ProcessesClient() {
	const api = useApi();
	const [pendingId, setPendingId] = useState<string | null>(null);

	const { data, isLoading, error, refetch } = api.useQuery(
		"get",
		"/admin/processes",
		{},
		{
			// The worker re-reads the toggles every few seconds, so keep the page
			// roughly in sync with what is actually running.
			refetchInterval: 10_000,
		},
	);

	const updateProcess = api.useMutation(
		"patch",
		"/admin/processes/{processId}",
		{
			onSuccess: async (_result, variables) => {
				const id = variables.params.path.processId;
				toast.success(`${id} updated`);
				await refetch();
			},
			onSettled: () => {
				setPendingId(null);
			},
		},
	);

	if (isLoading) {
		return (
			<div className="flex flex-col gap-4">
				<Skeleton className="h-24 w-full" />
				<Skeleton className="h-24 w-full" />
				<Skeleton className="h-24 w-full" />
			</div>
		);
	}

	if (error || !data) {
		return (
			<p className="text-muted-foreground text-sm">
				Could not load background processes.
			</p>
		);
	}

	const disabled = data.processes.filter((process) => !process.enabled);

	return (
		<div className="flex flex-col gap-6">
			{disabled.length > 0 ? (
				<div className="border-destructive/40 bg-destructive/5 flex items-center gap-3 rounded-lg border px-4 py-3">
					<AlertTriangle className="text-destructive h-4 w-4 shrink-0" />
					<p className="text-sm">
						{disabled.length}{" "}
						{disabled.length === 1 ? "process is" : "processes are"} disabled:{" "}
						{disabled.map((process) => process.label).join(", ")}. Work queues
						keep filling up while a process is off.
					</p>
				</div>
			) : null}

			<div className="grid gap-4 xl:grid-cols-2">
				{data.processes.map((process) => {
					const isPending = pendingId === process.id;

					return (
						<Card key={process.id}>
							<CardHeader>
								<div className="flex items-start justify-between gap-4">
									<div className="min-w-0">
										<CardTitle className="flex flex-wrap items-center gap-2">
											{process.label}
											<Badge variant="outline">{process.kind}</Badge>
											{process.enabled ? null : (
												<Badge variant="destructive">disabled</Badge>
											)}
										</CardTitle>
										<CardDescription className="mt-1">
											{process.description}
										</CardDescription>
									</div>
									<div className="flex shrink-0 items-center gap-2">
										{isPending ? (
											<Loader2 className="text-muted-foreground h-4 w-4 animate-spin" />
										) : null}
										<Switch
											checked={process.enabled}
											disabled={isPending}
											aria-label={`Toggle ${process.label}`}
											onCheckedChange={(checked) => {
												setPendingId(process.id);
												updateProcess.mutate({
													params: { path: { processId: process.id } },
													body: { enabled: checked },
												});
											}}
										/>
									</div>
								</div>
							</CardHeader>
							<CardContent>
								<p className="text-muted-foreground font-mono text-xs">
									{process.id}
								</p>
							</CardContent>
						</Card>
					);
				})}
			</div>
		</div>
	);
}
