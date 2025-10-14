"use client";

import { Github } from "lucide-react";
import { useRouter } from "next/navigation";
import { usePostHog } from "posthog-js/react";
import { useState } from "react";

import { RepositorySelector } from "@/components/repository/repository-selector";
import {
	Accordion,
	AccordionContent,
	AccordionItem,
	AccordionTrigger,
} from "@/lib/components/accordion";
import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { Label } from "@/lib/components/label";
import { RadioGroup, RadioGroupItem } from "@/lib/components/radio-group";
import { Separator } from "@/lib/components/separator";
import { toast } from "@/lib/components/use-toast";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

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

interface RepositorySelectStepProps {
	onSkip?: () => void;
}

interface CreateProjectData {
	name: string;
	organizationId: string;
	repositoryId: string;
	description?: string;
	visibility: "public" | "private";
	kind?: "static" | "dynamic";
}

export function RepositorySelectStep({ onSkip }: RepositorySelectStepProps) {
	const [selectedRepository, setSelectedRepository] =
		useState<Repository | null>(null);
	const [deploymentKind, setDeploymentKind] = useState<"static" | "dynamic">(
		"dynamic",
	);
	const posthog = usePostHog();
	const api = useApi();
	const { selectedOrganization } = useDashboardContext();
	const router = useRouter();

	const { data: organizationsData } = api.useQuery("get", "/orgs", {});
	const fallbackOrganization = organizationsData?.organizations?.[0] || null;
	const currentOrganization = selectedOrganization || fallbackOrganization;

	const createOrgMutation = api.useMutation("post", "/orgs");
	const createProjectMutation = api.useMutation(
		"post",
		"/projects/documentation",
	);
	const completeOnboardingMutation = api.useMutation(
		"post",
		"/user/me/complete-onboarding",
	);

	const handleRepositoryCreate = async (repo: Repository) => {
		posthog.capture("repository_created", {
			context: "onboarding",
			repository_name: repo.name,
			private: repo.private,
		});

		setSelectedRepository(repo);

		setTimeout(() => {
			handleSelectRepository(repo);
		}, 500);
	};

	const handleSelectRepository = async (repo: Repository) => {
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
				kind: deploymentKind,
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

	const handleSkip = () => {
		posthog.capture("repository_selection_skipped", { context: "onboarding" });
		onSkip?.();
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
					<RepositorySelector
						onRepositorySelect={handleSelectRepository}
						onRepositoryCreate={handleRepositoryCreate}
						selectedRepositoryId={selectedRepository?.id}
						maxDisplay={3}
						isLoading={createProjectMutation.isPending}
					/>

					<Separator />

					<Accordion type="single" collapsible>
						<AccordionItem value="advanced">
							<AccordionTrigger>Advanced Options</AccordionTrigger>
							<AccordionContent>
								<div className="space-y-3">
									<Label>Project Type</Label>
									<RadioGroup
										value={deploymentKind}
										onValueChange={(value) =>
											setDeploymentKind(value as "static" | "dynamic")
										}
										className="flex flex-col space-y-2"
									>
										<div className="flex items-start space-x-3 space-y-0">
											<RadioGroupItem value="dynamic" id="dynamic" />
											<div className="space-y-1 leading-none">
												<Label htmlFor="dynamic" className="cursor-pointer">
													Dynamic Application
												</Label>
												<p className="text-sm text-muted-foreground">
													Deploy Next.js applications with full SSR support
												</p>
											</div>
										</div>
										<div className="flex items-start space-x-3 space-y-0">
											<RadioGroupItem value="static" id="static" />
											<div className="space-y-1 leading-none">
												<Label htmlFor="static" className="cursor-pointer">
													Static
												</Label>
												<p className="text-sm text-muted-foreground">
													Build static docs from .mdx files in your repository
												</p>
											</div>
										</div>
									</RadioGroup>
								</div>
							</AccordionContent>
						</AccordionItem>
					</Accordion>

					<Separator />

					<div className="flex justify-between">
						<Button variant="outline" onClick={handleSkip}>
							Skip for now
						</Button>
						<div className="text-sm text-muted-foreground">
							You can connect repositories later from your dashboard
						</div>
					</div>
				</CardContent>
			</Card>
		</div>
	);
}
