import { Rocket } from "lucide-react";
import * as React from "react";

import { Step } from "@/components/ui/stepper";
import { useAuth } from "@/lib/auth-client";
import { useAppConfig } from "@/lib/config";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@meetploy/storybook";

export function WelcomeStep() {
	const { useSession } = useAuth();
	const session = useSession();
	const user = session.data?.user;
	const { codeStorageEnabled } = useAppConfig();
	const organization = { name: "Your Organization" };

	return (
		<Step>
			<div className="flex flex-col gap-6">
				<div className="flex flex-col gap-2 text-center">
					<h1 className="text-2xl font-bold">Welcome to Ploy!</h1>
					<p className="text-muted-foreground">
						Let's get you set up with everything you need to start using the
						platform.
					</p>
				</div>

				<Card>
					<CardHeader>
						<CardTitle className="flex items-center gap-2">
							<Rocket className="h-5 w-5" />
							Let's Get Started
						</CardTitle>
						<CardDescription>
							We've set up your account. Let's create your first project.
						</CardDescription>
					</CardHeader>
					<CardContent className="flex flex-col gap-4">
						<div className="grid grid-cols-2 gap-4">
							<div>
								<p className="text-sm font-medium">User</p>
								<p className="text-muted-foreground text-sm">{user?.name}</p>
							</div>
							<div>
								<p className="text-sm font-medium">Email</p>
								<p className="text-muted-foreground text-sm">{user?.email}</p>
							</div>
							<div>
								<p className="text-sm font-medium">Organization</p>
								<p className="text-muted-foreground text-sm">
									{organization?.name}
								</p>
							</div>
						</div>

						<div className="rounded-md bg-muted p-4">
							<p className="text-sm">
								In this onboarding process, we'll help you:
							</p>
							<ul className="mt-2 list-inside list-disc text-sm">
								{codeStorageEnabled ? (
									<li>Choose where your code lives: Ploy Git or GitHub</li>
								) : (
									<li>Connect your GitHub account and install the Ploy app</li>
								)}
								<li>Select or create a repository for your first project</li>
								<li>Get you ready to start deploying</li>
							</ul>
							<p className="mt-3 text-xs text-muted-foreground">
								{codeStorageEnabled
									? "With Ploy Git you can deploy without a GitHub account. You can connect GitHub later from your dashboard settings."
									: "GitHub connection is required to create and deploy projects. You can skip this step and connect GitHub later from your dashboard settings."}
							</p>
						</div>
					</CardContent>
				</Card>
			</div>
		</Step>
	);
}
