"use client";

import { Lock } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense } from "react";

import { useUser } from "@/hooks/useUser";
import { useAuth } from "@/lib/auth-client";

import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@meetploy/storybook";

function displayHost(origin: string | null): string | null {
	if (!origin) {
		return null;
	}
	try {
		return new URL(origin).host;
	} catch {
		return null;
	}
}

function DeploymentAccessDenied() {
	const searchParams = useSearchParams();
	const router = useRouter();
	const { signOut } = useAuth();
	const { user } = useUser();
	const forbidden = searchParams.get("reason") === "forbidden";
	const host = displayHost(searchParams.get("origin"));

	return (
		<div className="flex min-h-screen items-center justify-center p-4">
			<Card className="w-full max-w-md">
				<CardHeader className="text-center">
					<div className="bg-muted mx-auto mb-2 flex size-12 items-center justify-center rounded-full">
						<Lock className="size-5" />
					</div>
					<CardTitle>
						{forbidden
							? "No access to this deployment"
							: "Deployment not found"}
					</CardTitle>
					<CardDescription>
						{forbidden
							? `${host ?? "This deployment"} is private. Only members of the organization that owns it can open it.`
							: "This link does not point to a private deployment on Ploy."}
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-3">
					{forbidden && user?.email ? (
						<p className="text-muted-foreground text-center text-sm">
							Signed in as {user.email}
						</p>
					) : null}
					{forbidden ? (
						<Button
							className="w-full"
							variant="outline"
							onClick={async () => {
								await signOut();
								router.push("/login");
							}}
						>
							Sign in with a different account
						</Button>
					) : null}
					<Link href="/dashboard" className="block">
						<Button className="w-full" variant="ghost">
							Go to dashboard
						</Button>
					</Link>
				</CardContent>
			</Card>
		</div>
	);
}

export default function DeploymentAccessDeniedPage() {
	return (
		<Suspense>
			<DeploymentAccessDenied />
		</Suspense>
	);
}
