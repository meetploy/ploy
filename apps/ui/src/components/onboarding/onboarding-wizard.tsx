"use client";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { usePostHog } from "posthog-js/react";
import { useState } from "react";

import { useUser } from "@/hooks/useUser";
import { Card, CardContent } from "@/lib/components/card";
import { Stepper } from "@/lib/components/stepper";
import { useApi } from "@/lib/fetch-client";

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

export function OnboardingWizard() {
	const [activeStep, setActiveStep] = useState(0);
	const router = useRouter();
	const posthog = usePostHog();
	const queryClient = useQueryClient();
	const api = useApi();
	const { user } = useUser();
	// Note: /user/me/complete-onboarding endpoint not implemented yet
	const completeOnboarding = (api.useMutation as any)(
		"post",
		"/user/me/complete-onboarding",
	);

	const STEPS = getSteps();

	const handleStepChange = async (step: number) => {
		if (step >= STEPS.length) {
			posthog.capture("onboarding_completed", {
				completedSteps: STEPS.map((s) => s.id),
			});

			await completeOnboarding.mutateAsync({});
			const queryKey = api.queryOptions("get", "/user/me").queryKey;
			await queryClient.invalidateQueries({ queryKey });
			await queryClient.refetchQueries({ queryKey });
			router.push("/dashboard");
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

	const handleSkipRepository = async () => {
		// If user doesn't have GitHub connected at the last step, skip onboarding
		if (!user?.hasGitHubAccount) {
			posthog.capture("onboarding_skipped_no_github");
			await completeOnboarding.mutateAsync({});
			const queryKey = api.queryOptions("get", "/user/me").queryKey;
			await queryClient.invalidateQueries({ queryKey });
			await queryClient.refetchQueries({ queryKey });
			router.push("/dashboard");
			return;
		}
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
					onComplete={handleGitHubAuthComplete}
					onSkip={handleSkipGitHubAuth}
				/>
			);
		}

		if (activeStep === 2) {
			return (
				<GitHubConnectStep
					showAuthOnly={false}
					onComplete={handleGitHubAppComplete}
					onSkip={handleSkipGitHubApp}
				/>
			);
		}

		if (activeStep === 3) {
			return <RepositorySelectStep onSkip={handleSkipRepository} />;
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
						onStepChange={handleStepChange}
						className="mb-6"
					>
						{renderCurrentStep()}
					</Stepper>
				</CardContent>
			</Card>
		</div>
	);
}
