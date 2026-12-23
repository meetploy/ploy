"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { GitHubReconnectActions } from "@/components/github/github-reconnect";
import { useApi } from "@/lib/fetch-client";

import { Button, Input, Label } from "@meetploy/storybook";

interface MonorepoProjectPickerProps {
	repositoryId: string;
	repositoryName: string;
	organizationId: string;
	onProjectsCreated: (count: number) => void;
	onSkip: () => void;
}

interface PickerRow {
	configPath: string;
	dir: string;
	name: string;
	enabled: boolean;
	selected: boolean;
}

export function MonorepoProjectPicker({
	repositoryId,
	repositoryName,
	organizationId,
	onProjectsCreated,
	onSkip,
}: MonorepoProjectPickerProps) {
	const api = useApi();

	// Keep onSkip stable so effects don't re-fire when the parent re-renders
	const onSkipRef = useRef(onSkip);
	useEffect(() => {
		onSkipRef.current = onSkip;
	});

	const { data, isLoading, error, refetch } = api.useQuery(
		"get",
		"/repositories/{repositoryId}/detected-projects",
		{ params: { path: { repositoryId } } },
	);

	const createProject = api.useMutation("post", "/projects");

	// Derived rows (read-only source of truth from API)
	const baseRows = useMemo<PickerRow[] | null>(() => {
		if (!data?.projects || data.projects.length <= 1) {
			return null;
		}
		return data.projects.map((p) => {
			const leaf = p.dir ? p.dir.split("/").at(-1) : null;
			return {
				configPath: p.configPath,
				dir: p.dir,
				name: leaf ? `${repositoryName}-${leaf}` : repositoryName,
				enabled: p.enabled,
				selected: !p.enabled,
			};
		});
	}, [data, repositoryName]);

	// Auto-skip when data confirms this is not a monorepo (0 or 1 ploy.yaml)
	useEffect(() => {
		if (!isLoading && !error && data && baseRows === null) {
			onSkipRef.current();
		}
	}, [isLoading, error, data, baseRows]);

	// Editable state synced from baseRows
	const [rows, setRows] = useState<PickerRow[]>([]);
	useEffect(() => {
		if (baseRows) {
			setRows(baseRows);
		}
	}, [baseRows]);

	const [submitting, setSubmitting] = useState(false);

	if (error && "message" in error) {
		return (
			<div className="space-y-3">
				<div className="text-sm text-destructive">{error.message}</div>
				<p className="text-sm text-muted-foreground">
					Reconnect GitHub to continue with this repository.
				</p>
				<div className="flex flex-wrap items-center gap-2">
					<GitHubReconnectActions />
					<Button
						variant="ghost"
						size="sm"
						className="h-8 text-xs"
						onClick={() => void refetch()}
					>
						Try again
					</Button>
				</div>
			</div>
		);
	}

	if (error) {
		return (
			<div className="space-y-3">
				<div className="text-sm text-destructive">
					Failed to scan repository for ploy.yaml files.
				</div>
				<Button variant="outline" size="sm" onClick={onSkip}>
					Create as single project
				</Button>
			</div>
		);
	}

	// Show loading/scanning until we have confirmed monorepo data and rows are ready
	if (isLoading || !data || baseRows === null) {
		return (
			<div className="text-sm text-muted-foreground py-4">
				Scanning repository for ploy.yaml files…
			</div>
		);
	}

	// Guard: rows might still be empty on the first render cycle after baseRows appears
	if (rows.length === 0) {
		return (
			<div className="text-sm text-muted-foreground py-4">
				Scanning repository for ploy.yaml files…
			</div>
		);
	}

	const selectedCount = rows.filter((r) => r.selected && !r.enabled).length;

	async function handleCreate() {
		setSubmitting(true);
		let created = 0;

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
			} catch {
				// continue with remaining rows
			}
		}

		setSubmitting(false);
		onProjectsCreated(created);
	}

	return (
		<div className="space-y-4">
			<div>
				<p className="text-sm font-medium">
					Ploy monorepo detected — {rows.filter((r) => !r.enabled).length} app
					{rows.filter((r) => !r.enabled).length === 1 ? "" : "s"} found
				</p>
				<p className="text-sm text-muted-foreground">
					Select which apps to create as projects. Names are pre-filled from the
					config paths.
				</p>
			</div>

			<div className="rounded-md border divide-y">
				{rows.map((row, idx) => (
					<div
						key={row.configPath}
						className="flex items-start gap-3 px-3 py-2.5"
					>
						<input
							type="checkbox"
							id={`mp-toggle-${String(idx)}`}
							className="mt-2"
							disabled={row.enabled || submitting}
							checked={row.selected}
							aria-label={`Select ${row.configPath}`}
							onChange={(e) => {
								setRows((current) =>
									current.map((r, i) =>
										i === idx ? { ...r, selected: e.target.checked } : r,
									),
								);
							}}
						/>
						<div className="flex-1 space-y-1 min-w-0">
							<div className="text-xs font-mono text-muted-foreground truncate">
								{row.configPath}
							</div>
							<div className="flex items-center gap-2">
								<Label
									htmlFor={`mp-name-${String(idx)}`}
									className="text-xs uppercase tracking-wide text-muted-foreground shrink-0"
								>
									Name
								</Label>
								<Input
									id={`mp-name-${String(idx)}`}
									value={row.name}
									disabled={row.enabled || submitting}
									className="h-7 text-sm"
									onChange={(e) => {
										setRows((current) =>
											current.map((r, i) =>
												i === idx ? { ...r, name: e.target.value } : r,
											),
										);
									}}
								/>
								{row.enabled && (
									<span className="text-xs text-muted-foreground shrink-0">
										already enabled
									</span>
								)}
							</div>
						</div>
					</div>
				))}
			</div>

			<div className="flex items-center justify-between">
				<button
					type="button"
					onClick={onSkip}
					disabled={submitting}
					className="text-sm text-muted-foreground hover:text-foreground underline-offset-4 hover:underline"
				>
					Create as single project instead
				</button>
				<Button
					disabled={submitting || selectedCount === 0}
					onClick={() => void handleCreate()}
				>
					{submitting
						? "Creating…"
						: `Create ${String(selectedCount)} project${selectedCount === 1 ? "" : "s"}`}
				</Button>
			</div>
		</div>
	);
}
