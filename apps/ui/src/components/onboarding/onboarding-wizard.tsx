"use client";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { Stepper } from "@/components/ui/stepper";
import { useAnalytics } from "@/lib/analytics";
import { useApi } from "@/lib/fetch-client";

import { Card, CardContent } from "@meetploy/storybook";

import { GitHubConnectStep } from "./github-connect-step";
import { RepositorySelectStep } from "./repository-select-step";
import { WelcomeStep } from "./welcome-step";

const getSteps = () => [
	{
		id: "welcome",
		title: "Welcome",
	},
	{
		id: "github-auth",
		title: "GitHub Login",
		optional: true,
	},
	{
		id: "github-app",
		title: "Install App",
		optional: true,
	},
	{
		id: "repository",
		title: "Select Repository",
		optional: true,
	},
];

export function OnboardingWizard({ callbackUrl }: { callbackUrl: string }) {
	const [activeStep, setActiveStep] = useState(0);
	const router = useRouter();
	const { capture } = useAnalytics();
	const queryClient = useQueryClient();
	const api = useApi();
	// Note: /user/me/complete-onboarding endpoint not implemented yet
	const completeOnboarding = api.useMutation(
		"post",
		"/user/me/complete-onboarding",
	);

	const STEPS = getSteps();
	const hasTrackedStart = useRef(false);

	useEffect(() => {
		if (hasTrackedStart.current) {
			return;
		}
		hasTrackedStart.current = true;
		capture("onboarding_started", { step_name: STEPS[0]?.id ?? "welcome" });
		// Runs once on mount; STEPS is rebuilt each render but is a static list.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [capture]);

	const handleStepChange = async (step: number) => {
		const completedStep = STEPS[step - 1];
		if (completedStep) {
			capture("onboarding_step_completed", {
				step_number: step,
				step_name: completedStep.id,
			});
		}

		if (step >= STEPS.length) {
			capture("onboarding_completed", {
				steps_completed: STEPS.length,
			});

			await completeOnboarding.mutateAsync({});
			const queryKey = api.queryOptions("get", "/user/me").queryKey;
			await queryClient.invalidateQueries({ queryKey });
			await queryClient.refetchQueries({ queryKey });
			router.push(callbackUrl);
			return;
		}
		setActiveStep(step);
	};

	const handleGitHubAuthComplete = async () => {
		await handleStepChange(activeStep + 1);
	};

	const handleGitHubAppComplete = async () => {
		await handleStepChange(activeStep + 1);
	};

	const handleSkipGitHubAuth = async () => {
		await handleStepChange(activeStep + 1);
	};

	const handleSkipGitHubApp = async () => {
		await handleStepChange(activeStep + 1);
	};

	const renderCurrentStep = () => {
		if (activeStep === 0) {
			return <WelcomeStep />;
		}

		if (activeStep === 1) {
			return (
				<GitHubConnectStep
					showAuthOnly={true}
					onComplete={() => void handleGitHubAuthComplete()}
					onSkip={() => void handleSkipGitHubAuth()}
				/>
			);
		}

		if (activeStep === 2) {
			return (
				<GitHubConnectStep
					showAuthOnly={false}
					onComplete={() => void handleGitHubAppComplete()}
					onSkip={() => void handleSkipGitHubApp()}
				/>
			);
		}

		if (activeStep === 3) {
			return <RepositorySelectStep />;
		}

		return null;
	};

	const getStepperSteps = () => {
		return STEPS;
	};

	return (
		<div className="container mx-auto max-w-3xl py-10">
			<Card>
				<CardContent className="p-6 sm:p-8">
					<Stepper
						steps={getStepperSteps()}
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
