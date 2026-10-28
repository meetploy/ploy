"use client";

import { Loader2, Rocket, GitCommit, GitBranch, Tag, Link } from "lucide-react";
import { useMemo, useState } from "react";

import { toast } from "@/components/ui/use-toast";
import { useAnalytics } from "@/lib/analytics";
import { useApi } from "@/lib/fetch-client";

import { isPloyRepository } from "@meetploy/shared";
import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Input,
	Label,
	Switch,
} from "@meetploy/storybook";

interface CreateDeploymentDialogProps {
	isOpen: boolean;
	setIsOpen: (isOpen: boolean) => void;
	projectId: string;
	onDeploymentCreated: () => void;
}

type DetectedRefType = "Full SHA" | "Short SHA" | "GitHub URL" | "Branch/Tag";

function detectRefType(ref: string): DetectedRefType {
	if (/^[a-f0-9]{40}$/i.test(ref)) {
		return "Full SHA";
	}
	if (/^[a-f0-9]{7,12}$/i.test(ref)) {
		return "Short SHA";
	}
	if (ref.includes("github.com")) {
		return "GitHub URL";
	}
	return "Branch/Tag";
}

function getRefTypeIcon(refType: DetectedRefType) {
	switch (refType) {
		case "Full SHA":
		case "Short SHA":
			return <GitCommit className="h-3 w-3" />;
		case "GitHub URL":
			return <Link className="h-3 w-3" />;
		case "Branch/Tag":
			return <GitBranch className="h-3 w-3" />;
	}
}

export function CreateDeploymentDialog({
	isOpen,
	setIsOpen,
	projectId,
	onDeploymentCreated,
}: CreateDeploymentDialogProps) {
	const [editedRef, setEditedRef] = useState<string | null>(null);
	const [clearCache, setClearCache] = useState(false);
	const api = useApi();
	const { capture } = useAnalytics();

	const deployMutation = api.useMutation("post", "/projects/{id}/deploy");

	const { data: projectData } = api.useQuery(
		"get",
		"/projects/{id}",
		{
			params: {
				path: { id: projectId },
			},
		},
		{
			enabled: isOpen && !!projectId,
		},
	);

	const repositoryId = projectData?.project?.repositoryId;

	const { data: repositoryData } = api.useQuery(
		"get",
		"/repositories/{repositoryId}",
		{
			params: {
				path: { repositoryId: repositoryId ?? "" },
			},
		},
		{
			enabled: isOpen && !!repositoryId,
		},
	);

	const defaultBranch = repositoryData?.repository?.defaultBranch;
	const isPloy = isPloyRepository(repositoryData?.repository);

	// Until the user types, the default branch is pre-selected so deploying it
	// takes a single click.
	const ref = editedRef ?? defaultBranch ?? "";
	const isDefaultBranchSelected = !!defaultBranch && ref === defaultBranch;

	const detectedType = useMemo(() => {
		if (!ref.trim()) {
			return null;
		}
		return detectRefType(ref.trim());
	}, [ref]);

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();

		if (!ref.trim()) {
			toast({
				title: "Git reference is required",
				variant: "destructive",
			});
			return;
		}

		try {
			const result = await deployMutation.mutateAsync({
				params: { path: { id: projectId } },
				body: { ref: ref.trim(), clearCache },
			});

			if (result.isNewDeployment) {
				capture("deployment_triggered", {
					project_id: projectId,
					branch: ref.trim(),
					source: "manual",
					clear_cache: clearCache,
				});
				toast({
					title: "Deployment created",
					description: `Deploying commit ${result.deployment.commitSha.substring(0, 7)} from ${result.resolvedFrom.refType}`,
				});
			} else {
				toast({
					title: "Deployment already in progress",
					description: `Commit ${result.deployment.commitSha.substring(0, 7)} is already being deployed (${result.deployment.status})`,
				});
			}

			onDeploymentCreated();
			setEditedRef(null);
			setClearCache(false);
			setIsOpen(false);
		} catch (error) {
			toast({
				title: "Failed to create deployment",
				description:
					error instanceof Error ? error.message : "Unknown error occurred",
				variant: "destructive",
			});
		}
	};

	return (
		<Dialog
			open={isOpen}
			onOpenChange={(open) => {
				setIsOpen(open);
				if (!open) {
					setEditedRef(null);
					setClearCache(false);
				}
			}}
		>
			<DialogContent className="sm:max-w-[500px]">
				<DialogHeader>
					<DialogTitle>Create Deployment</DialogTitle>
					<DialogDescription>
						Deploy a specific commit, branch, or tag from your repository.
					</DialogDescription>
				</DialogHeader>

				<form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
					<div className="space-y-2">
						<Label htmlFor="ref">Git Reference</Label>
						{defaultBranch && (
							<div className="flex flex-wrap items-center gap-2">
								<Button
									type="button"
									size="xs"
									variant={isDefaultBranchSelected ? "secondary" : "outline"}
									onClick={() => {
										setEditedRef(defaultBranch);
									}}
									disabled={deployMutation.isPending}
								>
									<GitBranch className="h-3 w-3" />
									{defaultBranch}
								</Button>
								<span className="text-xs text-muted-foreground">
									Default branch
								</span>
							</div>
						)}
						<Input
							id="ref"
							placeholder={
								isPloy
									? "main, v1.0.0, or abc1234"
									: "main, v1.0.0, abc1234, or GitHub URL"
							}
							value={ref}
							onChange={(e) => {
								setEditedRef(e.target.value);
							}}
							onFocus={(e) => {
								if (editedRef === null) {
									e.currentTarget.select();
								}
							}}
							onKeyDown={(e) => {
								if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
									e.preventDefault();
									e.currentTarget.form?.requestSubmit();
								}
							}}
							disabled={deployMutation.isPending}
							autoFocus
						/>
						{detectedType && (
							<p className="text-xs text-muted-foreground flex items-center gap-1">
								{getRefTypeIcon(detectedType)}
								Detected: {detectedType}
							</p>
						)}
					</div>

					<div className="bg-muted rounded-md p-3 text-sm space-y-1">
						<p className="font-medium">Supported formats:</p>
						<ul className="list-none text-muted-foreground text-xs space-y-1">
							<li className="flex items-center gap-2">
								<GitBranch className="h-3 w-3" />
								Branch name:{" "}
								<code className="bg-background px-1 rounded">main</code>,{" "}
								<code className="bg-background px-1 rounded">
									feature/new-ui
								</code>
							</li>
							<li className="flex items-center gap-2">
								<Tag className="h-3 w-3" />
								Tag name:{" "}
								<code className="bg-background px-1 rounded">v1.0.0</code>,{" "}
								<code className="bg-background px-1 rounded">release-2024</code>
							</li>
							<li className="flex items-center gap-2">
								<GitCommit className="h-3 w-3" />
								Commit SHA:{" "}
								<code className="bg-background px-1 rounded">abc1234</code> or
								full 40-char SHA
							</li>
							{!isPloy && (
								<li className="flex items-center gap-2">
									<Link className="h-3 w-3" />
									GitHub URL: paste any commit/branch/tag URL
								</li>
							)}
						</ul>
					</div>

					<div className="flex items-center justify-between gap-4">
						<div className="space-y-0.5">
							<Label htmlFor="clear-cache">Clear build cache</Label>
							<p className="text-xs text-muted-foreground">
								Build in a fresh environment without cached dependencies or
								build output.
							</p>
						</div>
						<Switch
							id="clear-cache"
							checked={clearCache}
							onCheckedChange={setClearCache}
							disabled={deployMutation.isPending}
						/>
					</div>

					<DialogFooter>
						<Button
							type="button"
							variant="ghost"
							onClick={() => {
								setIsOpen(false);
							}}
							disabled={deployMutation.isPending}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							disabled={!ref.trim() || deployMutation.isPending}
						>
							{deployMutation.isPending ? (
								<>
									<Loader2 className="mr-2 h-4 w-4 animate-spin" />
									Creating...
								</>
							) : (
								<>
									<Rocket className="mr-2 h-4 w-4" />
									Deploy
								</>
							)}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
