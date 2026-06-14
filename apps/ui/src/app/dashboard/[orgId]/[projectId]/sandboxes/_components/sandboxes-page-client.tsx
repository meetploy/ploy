"use client";

import { useApi } from "@/lib/fetch-client";

import {
	GlassContainer,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	Time,
} from "@meetploy/storybook";

import { isSandboxActive, SandboxStatusBadge } from "./sandbox-status-badge";

interface Sandbox {
	id: string;
	externalId: string;
	status: string;
	image: string;
	createdAt: string;
	lastActiveAt: string;
}

interface SandboxesPageClientProps {
	projectId: string;
	initialSandboxes: Sandbox[];
}

export function SandboxesPageClient({
	projectId,
	initialSandboxes,
}: SandboxesPageClientProps) {
	const api = useApi();

	const { data } = api.useQuery(
		"get",
		"/projects/{id}/sandboxes",
		{ params: { path: { id: projectId } } },
		{ refetchInterval: 5000 },
	);

	const sandboxes = data?.sandboxes ?? initialSandboxes;
	const active = sandboxes.filter((s) =>
		isSandboxActive(s.status, s.lastActiveAt),
	).length;
	const idle = sandboxes.filter(
		(s) => s.status === "running" && !isSandboxActive(s.status, s.lastActiveAt),
	).length;
	const sleeping = sandboxes.filter((s) => s.status === "sleeping").length;

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-6 pt-6">
				<header>
					<h1 className="text-3xl font-bold tracking-tight dark:text-white text-gray-900">
						Sandboxes
					</h1>
					<div className="flex items-center gap-6 mt-2 text-sm dark:text-gray-500 text-gray-600 font-medium">
						<span>{sandboxes.length} total</span>
						<span>{active} active</span>
						<span>{idle} idle</span>
						<span>{sleeping} sleeping</span>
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
