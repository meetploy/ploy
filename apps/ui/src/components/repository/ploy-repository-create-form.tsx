"use client";

import { isValidRepoSlug } from "@meetploy/shared";
import { Input, Label } from "@meetploy/storybook";

export interface PloyRepositoryDraft {
	name: string;
	defaultBranch: string;
}

interface PloyRepositoryCreateFormProps {
	value: PloyRepositoryDraft;
	onChange: (value: PloyRepositoryDraft) => void;
	organizationLabel?: string;
	disabled?: boolean;
}

export function isValidPloyRepositoryDraft(draft: PloyRepositoryDraft) {
	return isValidRepoSlug(draft.name) && draft.defaultBranch.trim().length > 0;
}

export function PloyRepositoryCreateForm({
	value,
	onChange,
	organizationLabel,
	disabled,
}: PloyRepositoryCreateFormProps) {
	const showNameError = value.name.length > 0 && !isValidRepoSlug(value.name);

	return (
		<div className="space-y-4">
			<div className="space-y-2">
				<Label htmlFor="ploy-repo-name">Repository name</Label>
				<Input
					id="ploy-repo-name"
					placeholder="my-app"
					value={value.name}
					autoComplete="off"
					onChange={(event) => {
						onChange({ ...value, name: event.target.value.toLowerCase() });
					}}
					disabled={disabled}
					aria-invalid={showNameError}
				/>
				{showNameError ? (
					<p className="text-xs text-destructive">
						Use lowercase letters, numbers, ".", "_" and "-". Start and end with
						a letter or number.
					</p>
				) : (
					<p className="text-xs text-muted-foreground">
						{organizationLabel ? `${organizationLabel} / ` : ""}
						<span className="font-mono">{value.name || "my-app"}</span>
					</p>
				)}
			</div>
			<div className="space-y-2">
				<Label htmlFor="ploy-repo-branch">Production branch</Label>
				<Input
					id="ploy-repo-branch"
					placeholder="main"
					value={value.defaultBranch}
					autoComplete="off"
					onChange={(event) => {
						onChange({ ...value, defaultBranch: event.target.value });
					}}
					disabled={disabled}
				/>
				<p className="text-xs text-muted-foreground">
					Pushes to this branch deploy to production.
				</p>
			</div>
		</div>
	);
}
