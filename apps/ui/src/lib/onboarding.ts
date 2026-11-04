import type { SourceProviderChoice } from "./source-provider";

export type OnboardingIntent = "setup" | "join";

interface OnboardingStep {
	id:
		| "welcome"
		| "source"
		| "github-auth"
		| "github-app"
		| "repository"
		| "ploy-repository";
	title: string;
	optional?: boolean;
	customNextText?: string;
}

export function getOnboardingSteps({
	codeStorageEnabled,
	source,
	intent = "setup",
}: {
	codeStorageEnabled: boolean;
	source: SourceProviderChoice;
	intent?: OnboardingIntent;
}): OnboardingStep[] {
	const welcome: OnboardingStep = { id: "welcome", title: "Welcome" };
	if (intent === "join") {
		return [{ ...welcome, customNextText: "Continue to dashboard" }];
	}
	const github: OnboardingStep[] = [
		{ id: "github-auth", title: "GitHub Login", optional: true },
		{ id: "github-app", title: "Install App", optional: true },
		{ id: "repository", title: "Select Repository", optional: true },
	];
	if (!codeStorageEnabled) {
		return [welcome, ...github];
	}
	const sourceStep: OnboardingStep = { id: "source", title: "Source" };
	return source === "ploy"
		? [
				welcome,
				sourceStep,
				{ id: "ploy-repository", title: "Create Repository", optional: true },
			]
		: [welcome, sourceStep, ...github];
}
