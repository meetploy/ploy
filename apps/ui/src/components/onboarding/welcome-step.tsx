import { Rocket, Users } from "lucide-react";

import { Step } from "@/components/ui/stepper";

import { Label, RadioGroup, RadioGroupItem } from "@meetploy/storybook";

import type { OnboardingIntent } from "@/lib/onboarding";

export function WelcomeStep({
	value,
	onChange,
}: {
	value: OnboardingIntent;
	onChange: (value: OnboardingIntent) => void;
}) {
	return (
		<Step>
			<div className="space-y-6">
				<div className="space-y-2 text-center">
					<h1 className="text-2xl font-bold">Welcome to Ploy!</h1>
					<p className="text-muted-foreground">
						Your account is ready. What would you like to do?
					</p>
				</div>
				<RadioGroup
					value={value}
					onValueChange={(next) => {
						if (next === "setup" || next === "join") {
							onChange(next);
						}
					}}
					aria-label="How would you like to get started?"
					className="gap-4"
				>
					<Label
						htmlFor="onboarding-setup"
						className="flex cursor-pointer items-start gap-3 rounded-lg border p-5 normal-case tracking-normal has-[[data-checked]]:border-primary has-[[data-checked]]:ring-1 has-[[data-checked]]:ring-primary"
					>
						<RadioGroupItem
							id="onboarding-setup"
							value="setup"
							className="mt-1"
						/>
						<span className="space-y-2">
							<span className="flex items-center gap-2 text-base font-semibold">
								<Rocket className="h-5 w-5" />
								Set up a project
							</span>
							<span className="block text-sm font-normal text-muted-foreground">
								Create something new or deploy an existing project. Choose where
								to store your code next.
							</span>
						</span>
					</Label>
					<Label
						htmlFor="onboarding-join"
						className="flex cursor-pointer items-start gap-3 rounded-lg border p-5 normal-case tracking-normal has-[[data-checked]]:border-primary has-[[data-checked]]:ring-1 has-[[data-checked]]:ring-primary"
					>
						<RadioGroupItem
							id="onboarding-join"
							value="join"
							className="mt-1"
						/>
						<span className="space-y-2">
							<span className="flex items-center gap-2 text-base font-semibold">
								<Users className="h-5 w-5" />
								Just sign in
							</span>
							<span className="block text-sm font-normal text-muted-foreground">
								Joining a team or looking around? Go straight to your dashboard
								without connecting GitHub or creating a repository.
							</span>
						</span>
					</Label>
				</RadioGroup>
				<p className="text-center text-sm text-muted-foreground">
					You can always create a project or connect GitHub later.
				</p>
			</div>
		</Step>
	);
}
