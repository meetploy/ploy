import type { SourceProviderChoice } from "./source-provider";

export type OnboardingIntent = "setup" | "join";

interface OnboardingStep {
	id:
		| "billing"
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
	paymentMethodRequired = false,
	...options
}: {
	codeStorageEnabled: boolean;
	source: SourceProviderChoice;
	intent?: OnboardingIntent;
	paymentMethodRequired?: boolean;
}): OnboardingStep[] {
	// A locked account sees nothing but the trial step until it pays or
	// redeems an invite code.
	return paymentMethodRequired
		? [{ id: "billing", title: "Start trial" }]
		: getSetupSteps(options);
}

function getSetupSteps({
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
