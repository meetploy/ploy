"use client";

import { ArrowRight, CheckCircle2, GitBranch, Loader2 } from "lucide-react";
import { useState } from "react";

import {
	isValidPloyRepositoryDraft,
	PloyRepositoryCreateForm,
	type PloyRepositoryDraft,
} from "@/components/repository/ploy-repository-create-form";
import {
	PloyRepositoryPicker,
	type PloyRepositoryOption,
} from "@/components/repository/ploy-repository-picker";
import {
	ProjectKindRadio,
	type ProjectKindChoice,
} from "@/components/repository/project-kind-radio";
import { PushInstructionsPanel } from "@/components/repository/push-instructions-panel";
import { toast } from "@/components/ui/use-toast";
import { useAnalytics } from "@/lib/analytics";
import { useApi } from "@/lib/fetch-client";

import { toRepoSlug } from "@meetploy/shared";
import {
	Accordion,
	AccordionContent,
	AccordionItem,
	AccordionTrigger,
	Button,
	Input,
	Label,
	Separator,
} from "@meetploy/storybook";

import type { Project } from "@/lib/types";

export interface CreatedPloyProject {
	project: Project;
	organizationId: string;
	repository: { id: string; name: string; defaultBranch: string };
}

interface PloyProjectCreatorProps {
	/** Resolves the organization to create the project in. */
	resolveOrganization: () => Promise<{ id: string } | null>;
	organizationId?: string | null;
	context: "onboarding" | "new_project_dialog";
	onProjectCreated?: (created: CreatedPloyProject) => void;
	/** Called from the push-instructions screen when the user moves on. */
	onDone: (created: CreatedPloyProject) => void;
	doneLabel?: string;
}

type Mode = "create" | "pick";

export function PloyProjectCreator({
	resolveOrganization,
	organizationId,
	context,
	onProjectCreated,
	onDone,
	doneLabel = "Go to project",
}: PloyProjectCreatorProps) {
	const api = useApi();
	const { capture } = useAnalytics();
	const [mode, setMode] = useState<Mode>("create");
	const [draft, setDraft] = useState<PloyRepositoryDraft>({
		name: "",
		defaultBranch: "main",
	});
	const [projectName, setProjectName] = useState("");
	const [kind, setKind] = useState<ProjectKindChoice>("dynamic");
	const [picked, setPicked] = useState<PloyRepositoryOption | null>(null);
	const [created, setCreated] = useState<CreatedPloyProject | null>(null);
	const createProject = api.useMutation("post", "/projects");

	const isBusy = createProject.isPending;
	const canSubmit =
		mode === "create" ? isValidPloyRepositoryDraft(draft) : picked !== null;

	const submit = async () => {
		const organization = await resolveOrganization();
		if (!organization) {
			return;
		}
		const name =
			projectName.trim() ||
			(mode === "create" ? draft.name : (picked?.name ?? "app"));
		try {
			const result = await createProject.mutateAsync({
				body: {
					name,
					organizationId: organization.id,
					source: "ploy",
					kind,
					visibility: "private",
					...(mode === "create"
						? {
								newRepository: {
									name: draft.name,
									defaultBranch: draft.defaultBranch.trim(),
								},
							}
						: { repositoryId: picked?.id }),
				},
			});
			const repository = result.repository ?? {
				id: picked?.id ?? "",
				name: picked?.name ?? draft.name,
				defaultBranch: picked?.defaultBranch ?? draft.defaultBranch,
			};
			const next: CreatedPloyProject = {
				project: result.project as Project,
				organizationId: organization.id,
				repository: {
					id: repository.id,
					name: repository.name,
					defaultBranch: repository.defaultBranch,
				},
			};
			capture("project_created", {
				context,
				project_kind: kind,
				project_id: result.project.id,
			});
			setCreated(next);
			onProjectCreated?.(next);
		} catch (error) {
			toast({
				title: "Failed to create project",
				description:
					error instanceof Error ? error.message : "Unknown error occurred",
				variant: "destructive",
			});
		}
	};

	if (created) {
		return (
			<div className="space-y-5">
				<div className="flex items-start gap-3 rounded-md border bg-muted/40 p-4">
					<CheckCircle2 className="mt-0.5 h-5 w-5 text-green-600" />
					<div className="space-y-1">
						<p className="font-medium">
							{created.project.name} is ready for your first push
						</p>
						<p className="text-sm text-muted-foreground">
							Generate a push URL, add it as a git remote, and push. Ploy builds
							and deploys every push automatically.
						</p>
					</div>
				</div>
				<PushInstructionsPanel
					repositoryId={created.repository.id}
					defaultBranch={created.repository.defaultBranch}
					projectId={created.project.id}
				/>
				<div className="flex justify-end">
					<Button
						type="button"
						onClick={() => {
							onDone(created);
						}}
					>
						{doneLabel}
						<ArrowRight className="ml-2 h-4 w-4" />
					</Button>
				</div>
			</div>
		);
	}

	return (
		<div className="space-y-4">
			<div className="flex items-start gap-3 rounded-md bg-muted p-4 text-sm">
				<GitBranch className="mt-0.5 h-4 w-4 shrink-0" />
				<p>
					Ploy Git hosts your code for you. No GitHub account needed: create a
					repository, push to it with plain git, and every push deploys.
				</p>
			</div>

			{mode === "create" ? (
				<PloyRepositoryCreateForm
					value={draft}
					onChange={(value) => {
						setDraft(value);
					}}
					disabled={isBusy}
				/>
			) : organizationId ? (
				<PloyRepositoryPicker
					organizationId={organizationId}
					selectedId={picked?.id ?? null}
					onSelect={setPicked}
					disabled={isBusy}
				/>
			) : null}

			{organizationId ? (
				<Button
					type="button"
					variant="link"
					className="h-auto px-0 text-sm"
					onClick={() => {
						setMode(mode === "create" ? "pick" : "create");
					}}
					disabled={isBusy}
				>
					{mode === "create"
						? "Use an existing Ploy Git repository"
						: "Create a new repository instead"}
				</Button>
			) : null}

			<Separator />

			<Accordion multiple={false}>
				<AccordionItem value="advanced">
					<AccordionTrigger>Advanced Options</AccordionTrigger>
					<AccordionContent>
						<div className="space-y-4">
							<div className="space-y-2">
								<Label htmlFor="ploy-project-name">Project name</Label>
								<Input
									id="ploy-project-name"
									placeholder={
										mode === "create"
											? toRepoSlug(draft.name) || "my-app"
											: (picked?.name ?? "my-app")
									}
									value={projectName}
									onChange={(event) => {
										setProjectName(event.target.value);
									}}
									disabled={isBusy}
								/>
							</div>
							<ProjectKindRadio
								value={kind}
								onChange={setKind}
								idPrefix="ploy-kind"
								disabled={isBusy}
							/>
						</div>
					</AccordionContent>
				</AccordionItem>
			</Accordion>

			<div className="flex justify-end">
				<Button
					type="button"
					onClick={() => void submit()}
					disabled={!canSubmit || isBusy}
				>
					{isBusy ? (
						<>
							<Loader2 className="mr-2 h-4 w-4 animate-spin" />
							Creating…
						</>
					) : (
						"Create project"
					)}
				</Button>
			</div>
		</div>
	);
}
