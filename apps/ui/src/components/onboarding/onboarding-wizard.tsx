"use client";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { Stepper } from "@/components/ui/stepper";
import { toast } from "@/components/ui/use-toast";
import { useSourceProviderPreference } from "@/hooks/useSourceProviderPreference";
import { useUser } from "@/hooks/useUser";
import { useAnalytics } from "@/lib/analytics";
import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";
import { getOnboardingSteps } from "@/lib/onboarding";

import { Card, CardContent } from "@meetploy/storybook";

import { GitHubConnectStep } from "./github-connect-step";
import { PloyRepositoryStep } from "./ploy-repository-step";
import { RepositorySelectStep } from "./repository-select-step";
import { SourceSelectStep } from "./source-select-step";
import { TrialStep } from "./trial-step";
import { WelcomeStep } from "./welcome-step";

import type { CreatedPloyProject } from "@/components/repository/ploy-project-creator";
import type { OnboardingIntent } from "@/lib/onboarding";

export function OnboardingWizard({ callbackUrl }: { callbackUrl: string }) {
	const [activeStep, setActiveStep] = useState(0);
	const [intent, setIntent] = useState<OnboardingIntent>("setup");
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
		intent,
		paymentMethodRequired: !!user?.paymentMethodRequired,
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
		if (completeOnboarding.isPending) {
			return;
		}
		try {
			await completeOnboarding.mutateAsync({});
			capture("onboarding_completed", {
				steps_completed: activeStep + 1,
			});
			const queryKey = api.queryOptions("get", "/user/me").queryKey;
			await queryClient.invalidateQueries({ queryKey });
			router.push(destination);
		} catch (error) {
			toast({
				title: "Could not finish onboarding",
				description:
					error instanceof Error ? error.message : "Please try again.",
				variant: "destructive",
			});
		}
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
			case "billing":
				return <TrialStep />;
			case "welcome":
				return <WelcomeStep value={intent} onChange={setIntent} />;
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

	// A locked account only sees the trial step: no stepper, nothing to skip.
	if (currentStepId === "billing") {
		return (
			<div className="container mx-auto max-w-3xl py-10">
				<Card>
					<CardContent className="p-6 sm:p-8">
						<TrialStep />
					</CardContent>
				</Card>
			</div>
		);
	}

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
						nextButtonDisabled={
							completeOnboarding.isPending ||
							(activeStep === STEPS.length - 1 && currentStepId !== "welcome")
						}
					>
						{renderCurrentStep()}
					</Stepper>
				</CardContent>
			</Card>
		</div>
	);
}
