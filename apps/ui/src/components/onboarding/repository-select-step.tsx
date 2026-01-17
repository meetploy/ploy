"use client";

import { Github } from "lucide-react";
import { useRouter } from "next/navigation";
import { usePostHog } from "posthog-js/react";
import { useState } from "react";

import { RepositoryProjectCreator } from "@/components/repository/repository-project-creator";
import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { Separator } from "@/lib/components/separator";
import { toast } from "@/lib/components/use-toast";
import { useAppConfig } from "@/lib/config";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import type { TemplateType } from "@/components/repository/repository-selector";

interface Repository {
	id: number;
	name: string;
	full_name: string;
	description?: string;
	private: boolean;
	html_url: string;
	default_branch: string;
	language?: string;
	stargazers_count: number;
	forks_count: number;
	updated_at: string;
	pushed_at: string;
	connected: boolean;
}

interface CreateProjectData {
	name: string;
	organizationId: string;
	repositoryId: string;
	description?: string;
	visibility: "public" | "private";
	kind?: "static" | "dynamic";
}

export function RepositorySelectStep() {
	const [selectedRepository, setSelectedRepository] =
		useState<Repository | null>(null);
	const posthog = usePostHog();
	const api = useApi();
	const config = useAppConfig();
	const { selectedOrganization } = useDashboardContext();
	const router = useRouter();

	const { data: organizationsData } = api.useQuery("get", "/orgs", {});
	const fallbackOrganization = organizationsData?.organizations?.[0] || null;
	const currentOrganization = selectedOrganization || fallbackOrganization;

	const createOrgMutation = api.useMutation("post", "/orgs");
	const createProjectMutation = api.useMutation("post", "/projects");
	const completeOnboardingMutation = api.useMutation(
		"post",
		"/user/me/complete-onboarding",
	);

	const handleRepositoryCreate = async (
		repo: Repository,
		template: TemplateType,
	) => {
		posthog.capture("repository_created", {
			context: "onboarding",
			repository_name: repo.name,
			private: repo.private,
			template,
		});

		setSelectedRepository(repo);

		// Auto-select "dynamic" kind for templates, as they are app templates
		setTimeout(() => {
			handleSelectRepository(repo, "dynamic");
		}, 500);
	};

	const handleSelectRepository = async (
		repo: Repository,
		kind: "static" | "dynamic",
	) => {
		let organizationToUse = currentOrganization;

		// If no organization exists, create a default one
		if (!organizationToUse) {
			try {
				const orgResult = await createOrgMutation.mutateAsync({
					body: {
						name: "Default Organization",
					},
				});
				organizationToUse = orgResult.organization;

				toast({
					title: "Organization created",
					description: "A default organization has been created for you.",
				});
			} catch (error) {
				toast({
					title: "Failed to create organization",
					description:
						error instanceof Error ? error.message : "Unknown error occurred",
					variant: "destructive",
				});
				return;
			}
		}

		try {
			// Create documentation project
			const projectData: CreateProjectData = {
				name: repo.name,
				organizationId: organizationToUse.id,
				repositoryId: repo.id.toString(),
				description: repo.description || repo.full_name,
				visibility: repo.private ? "private" : "public",
				kind: kind,
			};

			const result = await createProjectMutation.mutateAsync({
				body: projectData,
			});

			posthog.capture("documentation_project_created", {
				context: "onboarding",
				repository_name: repo.full_name,
				project_id: result.project.id,
			});

			// Mark onboarding as completed
			await completeOnboardingMutation.mutateAsync({});

			toast({
				title: "Project created!",
				description: `${repo.full_name} project has been created.`,
			});

			// Redirect to the project page
			router.push(`/dashboard/${organizationToUse.id}/${result.project.id}`);
		} catch (error) {
			toast({
				title: "Failed to create project",
				description:
					error instanceof Error ? error.message : "Unknown error occurred",
				variant: "destructive",
			});
		}
	};

	return (
		<div className="space-y-6">
			<div className="text-center space-y-2">
				<h2 className="text-2xl font-semibold">Choose a Repository</h2>
				<p className="text-muted-foreground">
					Select a repository to create a project, or create a new one
				</p>
			</div>

			<Card>
				<CardHeader>
					<CardTitle className="flex items-center gap-2">
						<Github className="h-5 w-5" />
						Your GitHub Repositories
					</CardTitle>
					<CardDescription>
						Select an existing repository to create a project or create a new
						one
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-4">
					<RepositoryProjectCreator
						onRepositorySelect={handleSelectRepository}
						onRepositoryCreate={handleRepositoryCreate}
						selectedRepositoryId={selectedRepository?.id}
						maxDisplay={3}
						isLoading={createProjectMutation.isPending}
					/>

					<Separator />

					<div className="flex flex-col sm:flex-row justify-between gap-3 sm:items-center">
						<Button
							variant="outline"
							onClick={() => {
								posthog.capture("github_app_configure_clicked", {
									context: "onboarding",
								});
								window.open(
									`https://github.com/apps/${config.githubAppName}/installations/new`,
									"_blank",
								);
							}}
							className="w-full sm:w-auto"
						>
							<Github className="mr-2 h-4 w-4" />
							Configure GitHub App
						</Button>
						<div className="text-sm text-muted-foreground text-center sm:text-left">
							Configure the app to sync your existing repositories
						</div>
					</div>
				</CardContent>
			</Card>
		</div>
	);
}
