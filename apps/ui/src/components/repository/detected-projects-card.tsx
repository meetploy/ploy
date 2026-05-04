"use client";

import { useEffect, useState } from "react";

import { useApi } from "@/lib/fetch-client";

import { Button, Input, Label } from "@meetploy/storybook";

interface DetectedProjectsCardProps {
	repositoryId: string;
	organizationId: string;
	/** Called once at least one project has been created. */
	onProjectsCreated?: (createdCount: number) => void;
}

interface PickerRow {
	configPath: string;
	dir: string;
	name: string;
	originalName: string;
	enabled: boolean;
	pendingId: string | null;
	selected: boolean;
}

/**
 * Lists ploy.yaml files detected in a connected repository and lets the
 * user enable any subset as projects. Each row's name defaults to the
 * parent directory and is editable inline. Already-enabled projects are
 * shown as disabled checkboxes; previously-pending detections are
 * pre-selected.
 *
 * Uses the API endpoints shipped with multi-project monorepo support:
 *   - GET  /repositories/:id/detected-projects
 *   - POST /projects (with ployConfigPath)
 */
export function DetectedProjectsCard({
	repositoryId,
	organizationId,
	onProjectsCreated,
}: DetectedProjectsCardProps) {
	const api = useApi();

	const { data, isLoading, error, refetch } = api.useQuery(
		"get",
		"/repositories/{repositoryId}/detected-projects",
		{
			params: { path: { repositoryId } },
		},
	);

	const createProject = api.useMutation("post", "/projects");

	const [rows, setRows] = useState<PickerRow[]>([]);
	const [submitting, setSubmitting] = useState(false);
	const [resultMessage, setResultMessage] = useState<string | null>(null);

	useEffect(() => {
		if (!data?.projects) {
			return;
		}
		setRows(
			data.projects.map((p) => ({
				configPath: p.configPath,
				dir: p.dir,
				name: p.name,
				originalName: p.name,
				enabled: p.enabled,
				pendingId: p.pendingId,
				selected: !p.enabled,
			})),
		);
	}, [data]);

	if (isLoading) {
		return (
			<div className="text-sm text-muted-foreground">
				Scanning repository for ploy.yaml files…
			</div>
		);
	}

	if (error) {
		return (
			<div className="text-sm text-destructive">
				Failed to scan repository. Try again.
			</div>
		);
	}

	if (!data || data.projects.length === 0) {
		return (
			<div className="text-sm text-muted-foreground">
				No ploy.yaml files detected in this repository.
			</div>
		);
	}

	const enableable = rows.filter((row) => !row.enabled);
	const selectedCount = rows.filter(
		(row) => row.selected && !row.enabled,
	).length;

	async function handleCreate() {
		setSubmitting(true);
		setResultMessage(null);
		let created = 0;
		const failures: string[] = [];

		for (const row of rows) {
			if (row.enabled || !row.selected) {
				continue;
			}
			try {
				await createProject.mutateAsync({
					body: {
						name: row.name,
						organizationId,
						repositoryId,
						kind: "dynamic",
						ployConfigPath: row.configPath,
					},
				});
				created += 1;
			} catch (err) {
				failures.push(
					`${row.configPath}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}

		setSubmitting(false);
		if (created > 0) {
			onProjectsCreated?.(created);
			await refetch();
		}
		if (failures.length > 0) {
			setResultMessage(
				`Created ${String(created)} project(s). ${String(failures.length)} failed: ${failures.join("; ")}`,
			);
		} else {
			setResultMessage(`Created ${String(created)} project(s).`);
		}
	}

	return (
		<div className="rounded-md border bg-card">
			<div className="border-b px-4 py-3">
				<div className="font-medium">Detected ploy.yaml files</div>
				<div className="text-sm text-muted-foreground">
					{data.workspacePath
						? `Workspace config: ${data.workspacePath}`
						: "No ploy-workspace.yaml detected. node_modules/ is excluded by default."}
				</div>
			</div>

			<div className="divide-y">
				{rows.map((row, idx) => (
					<div
						key={row.configPath}
						className="flex items-start gap-3 px-4 py-3"
					>
						<input
							type="checkbox"
							id={`detected-toggle-${String(idx)}`}
							className="mt-2"
							disabled={row.enabled || submitting}
							checked={row.selected}
							aria-label={`Enable project '${row.name}' (${row.configPath})`}
							onChange={(e) => {
								setRows((current) =>
									current.map((r, i) =>
										i === idx ? { ...r, selected: e.target.checked } : r,
									),
								);
							}}
						/>
						<div className="flex-1 space-y-1">
							<div className="text-sm font-mono">{row.configPath}</div>
							<div className="flex items-center gap-2">
								<Label
									htmlFor={`detected-name-${String(idx)}`}
									className="text-xs uppercase tracking-wide text-muted-foreground"
								>
									Name
								</Label>
								<Input
									id={`detected-name-${String(idx)}`}
									value={row.name}
									disabled={row.enabled || submitting}
									className="h-8 max-w-xs"
									onChange={(e) => {
										setRows((current) =>
											current.map((r, i) =>
												i === idx ? { ...r, name: e.target.value } : r,
											),
										);
									}}
								/>
								{row.enabled && (
									<span className="text-xs text-muted-foreground">
										(already enabled)
									</span>
								)}
								{!row.enabled && row.pendingId && (
									<span className="text-xs text-muted-foreground">
										(pending — newly detected)
									</span>
								)}
							</div>
						</div>
					</div>
				))}
			</div>

			{data.invalid.length > 0 && (
				<div className="border-t px-4 py-3 text-xs text-destructive">
					<div className="font-medium">Skipped (invalid):</div>
					<ul className="list-disc pl-5">
						{data.invalid.map((entry) => (
							<li key={entry.path}>
								<span className="font-mono">{entry.path}</span>: {entry.reason}
							</li>
						))}
					</ul>
				</div>
			)}

			<div className="flex items-center justify-between gap-3 border-t px-4 py-3">
				<div className="text-xs text-muted-foreground">
					{enableable.length === 0
						? "All detected projects are already enabled."
						: `${String(selectedCount)} of ${String(enableable.length)} selected`}
				</div>
				<Button
					disabled={submitting || selectedCount === 0}
					onClick={() => void handleCreate()}
				>
					{submitting
						? "Creating…"
						: `Enable ${String(selectedCount)} project${selectedCount === 1 ? "" : "s"}`}
				</Button>
			</div>

			{resultMessage && (
				<div className="border-t px-4 py-3 text-sm">{resultMessage}</div>
			)}
		</div>
	);
}
