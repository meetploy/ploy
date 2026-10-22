"use client";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { Stepper } from "@/components/ui/stepper";
import { useSourceProviderPreference } from "@/hooks/useSourceProviderPreference";
import { useUser } from "@/hooks/useUser";
import { useAnalytics } from "@/lib/analytics";
import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";

import { Card, CardContent } from "@meetploy/storybook";

import { GitHubConnectStep } from "./github-connect-step";
import { PloyRepositoryStep } from "./ploy-repository-step";
import { RepositorySelectStep } from "./repository-select-step";
import { SourceSelectStep } from "./source-select-step";
import { WelcomeStep } from "./welcome-step";

import type { CreatedPloyProject } from "@/components/repository/ploy-project-creator";
import type { SourceProviderChoice } from "@/lib/source-provider";

type StepId =
	| "welcome"
	| "source"
	| "github-auth"
	| "github-app"
	| "repository"
	| "ploy-repository";

interface OnboardingStep {
	id: StepId;
	title: string;
	optional?: boolean;
}

export function getOnboardingSteps({
	codeStorageEnabled,
	source,
}: {
	codeStorageEnabled: boolean;
	source: SourceProviderChoice;
}): OnboardingStep[] {
	const welcome: OnboardingStep = { id: "welcome", title: "Welcome" };
	const github: OnboardingStep[] = [
		{ id: "github-auth", title: "GitHub Login", optional: true },
		{ id: "github-app", title: "Install App", optional: true },
		{ id: "repository", title: "Select Repository", optional: true },
	];
	if (!codeStorageEnabled) {
		return [welcome, ...github];
	}
	const sourceStep: OnboardingStep = { id: "source", title: "Source" };
	if (source === "ploy") {
		return [
			welcome,
			sourceStep,
			{ id: "ploy-repository", title: "Create Repository", optional: true },
		];
	}
	return [welcome, sourceStep, ...github];
}

export function OnboardingWizard({ callbackUrl }: { callbackUrl: string }) {
	const [activeStep, setActiveStep] = useState(0);
	const router = useRouter();
	const { capture } = useAnalytics();
	const queryClient = useQueryClient();
	const api = useApi();
	const config = useAppConfig();
	const { user } = useUser();
	const { source, setSource } = useSourceProviderPreference(
		!!user?.hasGitHubAccount,
	);
	const [ployProjectCreated, setPloyProjectCreated] = useState(false);
	const completeOnboarding = api.useMutation(
		"post",
		"/user/me/complete-onboarding",
	);

	const STEPS = getOnboardingSteps({
		codeStorageEnabled: config.codeStorageEnabled,
		source,
	});
	const currentStepId = STEPS[activeStep]?.id;
	const firstStepId = STEPS[0]?.id ?? "welcome";
	const hasTrackedStart = useRef(false);

	useEffect(() => {
		if (hasTrackedStart.current) {
			return;
		}
		hasTrackedStart.current = true;
		capture("onboarding_started", { step_name: firstStepId });
	}, [capture, firstStepId]);

	const finishOnboarding = async (destination: string) => {
		capture("onboarding_completed", {
			steps_completed: STEPS.length,
		});

		await completeOnboarding.mutateAsync({});
		const queryKey = api.queryOptions("get", "/user/me").queryKey;
		await queryClient.invalidateQueries({ queryKey });
		await queryClient.refetchQueries({ queryKey });
		router.push(destination);
	};

	const handleStepChange = async (step: number) => {
		const completedStep = STEPS[step - 1];
		if (completedStep && step > activeStep) {
			capture("onboarding_step_completed", {
				step_number: step,
				step_name: completedStep.id,
			});
		}

		if (step >= STEPS.length) {
			await finishOnboarding(callbackUrl);
			return;
		}
		setActiveStep(Math.max(0, step));
	};

	const next = () => void handleStepChange(activeStep + 1);

	const handlePloyDone = (created: CreatedPloyProject) => {
		void finishOnboarding(
			`/dashboard/${created.organizationId}/${created.project.id}`,
		);
	};

	const renderCurrentStep = () => {
		switch (currentStepId) {
			case "welcome":
				return <WelcomeStep />;
			case "source":
				return <SourceSelectStep value={source} onChange={setSource} />;
			case "github-auth":
				return (
					<GitHubConnectStep
						showAuthOnly={true}
						onComplete={next}
						onSkip={next}
					/>
				);
			case "github-app":
				return (
					<GitHubConnectStep
						showAuthOnly={false}
						onComplete={next}
						onSkip={next}
					/>
				);
			case "repository":
				return <RepositorySelectStep />;
			case "ploy-repository":
				return (
					<PloyRepositoryStep
						onProjectCreated={() => {
							setPloyProjectCreated(true);
						}}
						onDone={handlePloyDone}
					/>
				);
			default:
				return null;
		}
	};

	return (
		<div className="container mx-auto max-w-3xl py-10">
			<Card>
				<CardContent className="p-6 sm:p-8">
					<Stepper
						steps={STEPS.map((step) =>
							step.id === "ploy-repository" && ployProjectCreated
								? { ...step, optional: false }
								: step,
						)}
						activeStep={activeStep}
						onStepChange={(step: number) => void handleStepChange(step)}
						className="mb-6"
					>
						{renderCurrentStep()}
					</Stepper>
				</CardContent>
			</Card>
		</div>
	);
}
