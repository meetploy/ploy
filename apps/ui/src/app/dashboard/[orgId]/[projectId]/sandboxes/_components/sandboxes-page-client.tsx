"use client";

import { useState } from "react";

import { useApi } from "@/lib/fetch-client";

import {
	GlassContainer,
	Label,
	Switch,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	Time,
} from "@meetploy/storybook";

import { SandboxStatusBadge } from "./sandbox-status-badge";

export interface Sandbox {
	id: string;
	externalId: string;
	status: string;
	image: string;
	createdAt: string;
	lastActiveAt: string;
	destroyedReason: string | null;
	active: boolean;
}

interface SandboxesPageClientProps {
	projectId: string;
	/** Every sandbox, including destroyed ones. */
	initialSandboxes: Sandbox[];
}

const DESTROYED_REASONS: Record<string, string> = {
	provider_missing: "Machine no longer exists",
	provider_destroyed: "Machine expired or was cancelled",
};

export function SandboxesPageClient({
	projectId,
	initialSandboxes,
}: SandboxesPageClientProps) {
	const api = useApi();
	const [showHistory, setShowHistory] = useState(false);

	const { data } = api.useQuery(
		"get",
		"/projects/{id}/sandboxes",
		{
			params: {
				path: { id: projectId },
				query: showHistory ? { includeDestroyed: "true" } : {},
			},
		},
		{ refetchInterval: 5000 },
	);

	const sandboxes =
		data?.sandboxes ??
		(showHistory
			? initialSandboxes
			: initialSandboxes.filter((s) => s.status !== "destroyed"));
	const live = sandboxes.filter((s) => s.status !== "destroyed");
	const active = live.filter((s) => s.active).length;
	const idle = live.filter((s) => s.status === "running" && !s.active).length;
	const sleeping = live.filter((s) => s.status === "sleeping").length;

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-6 pt-6">
				<header className="flex flex-wrap items-end justify-between gap-4">
					<div>
						<h1 className="text-3xl font-bold tracking-tight dark:text-white text-gray-900">
							Sandboxes
						</h1>
						<div className="flex items-center gap-6 mt-2 text-sm dark:text-gray-500 text-gray-600 font-medium">
							<span>{live.length} total</span>
							<span>{active} active</span>
							<span>{idle} idle</span>
							<span>{sleeping} sleeping</span>
						</div>
					</div>
					<div className="flex items-center gap-2">
						<Switch
							id="sandbox-history"
							checked={showHistory}
							onCheckedChange={setShowHistory}
						/>
						<Label htmlFor="sandbox-history">Show destroyed</Label>
					</div>
				</header>

				<GlassContainer
					rounded="2xl"
					shadow="lg"
					className="p-0 overflow-hidden"
				>
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>ID</TableHead>
								<TableHead>Status</TableHead>
								<TableHead>Image</TableHead>
								<TableHead>Created</TableHead>
								<TableHead>Last active</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{sandboxes.length === 0 && (
								<TableRow>
									<TableCell
										colSpan={5}
										className="text-center text-sm text-muted-foreground"
									>
										No active sandboxes.
									</TableCell>
								</TableRow>
							)}
							{sandboxes.map((sandbox) => (
								<TableRow key={sandbox.id}>
									<TableCell className="font-mono text-xs">
										{sandbox.externalId}
									</TableCell>
									<TableCell>
										<SandboxStatusBadge
											status={sandbox.status}
											active={sandbox.active}
										/>
										{sandbox.destroyedReason && (
											<p className="mt-1 text-xs text-muted-foreground">
												{DESTROYED_REASONS[sandbox.destroyedReason] ??
													sandbox.destroyedReason}
											</p>
										)}
									</TableCell>
									<TableCell className="font-mono text-xs">
										{sandbox.image}
									</TableCell>
									<TableCell>
										<Time timestamp={sandbox.createdAt} />
									</TableCell>
									<TableCell>
										<Time timestamp={sandbox.lastActiveAt} />
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				</GlassContainer>
			</div>
		</div>
	);
}
