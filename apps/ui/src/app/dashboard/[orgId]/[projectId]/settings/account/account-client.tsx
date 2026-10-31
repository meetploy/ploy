"use client";

import { Github, CheckCircle, XCircle, Loader2 } from "lucide-react";
import { useState } from "react";

import { GitHubReconnectActions } from "@/components/github/github-reconnect";
import { toast } from "@/components/ui/use-toast";
import { useDeleteAccount, useUpdateUser } from "@/hooks/useUser";
import { useUser } from "@/hooks/useUser";
import { useAuth } from "@/lib/auth-client";
import { useAppConfig } from "@/lib/config";

import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
	Input,
	Label,
} from "@meetploy/storybook";

export function AccountClient() {
	const { user } = useUser();
	const { linkSocial } = useAuth();
	const config = useAppConfig();

	const [name, setName] = useState(user?.name ?? "");
	const [email, setEmail] = useState(user?.email ?? "");
	const [isConnectingGitHub, setIsConnectingGitHub] = useState(false);

	const updateUserMutation = useUpdateUser();
	const deleteAccountMutation = useDeleteAccount();

	const handleUpdateUser = async () => {
		try {
			const result = await updateUserMutation.mutateAsync({
				body: {
					name: name || undefined,
					email: email || undefined,
				},
			});

			toast({
				title: "Success",
				description: result.message,
			});
		} catch (error) {
			toast({
				title: "Error",
				description:
					error instanceof Error ? error.message : "An error occurred",
				variant: "destructive",
			});
		}
	};

	const handleDeleteAccount = async () => {
		const confirmed = window.confirm(
			"Are you sure you want to delete your account? This action cannot be undone.",
		);

		if (!confirmed) {
			return;
		}

		try {
			await deleteAccountMutation.mutateAsync({});

			toast({
				title: "Account Deleted",
				description: "Your account has been successfully deleted.",
			});
		} catch (error) {
			toast({
				title: "Error",
				description:
					error instanceof Error ? error.message : "An error occurred",
				variant: "destructive",
			});
		}
	};

	const handleConnectGitHub = async () => {
		setIsConnectingGitHub(true);
		try {
			const { error } = await linkSocial({
				provider: "github",
				callbackURL: config.authCallbackUrl,
			});
			if (error) {
				throw new Error(error.message ?? "Failed to connect to GitHub");
			}
			toast({
				title: "Success",
				description: "GitHub account connected successfully.",
			});
		} catch (error: unknown) {
			toast({
				title: (error as Error)?.message ?? "Failed to connect to GitHub",
				variant: "destructive",
			});
		} finally {
			setIsConnectingGitHub(false);
		}
	};

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Account</h2>
				</div>
				<div className="space-y-4">
					<Card>
						<CardHeader>
							<CardTitle>Account Information</CardTitle>
							<CardDescription>Update your account details</CardDescription>
						</CardHeader>
						<CardContent className="space-y-4">
							<div className="space-y-2">
								<Label htmlFor="name">Name</Label>
								<Input
									id="name"
									value={name}
									onChange={(e) => {
										setName(e.target.value);
									}}
								/>
							</div>
							<div className="space-y-2">
								<Label htmlFor="email">Email</Label>
								<Input
									id="email"
									value={email}
									onChange={(e) => {
										setEmail(e.target.value);
									}}
								/>
							</div>
						</CardContent>
						<CardFooter className="flex justify-between">
							<Button variant="outline">Cancel</Button>
							<Button
								onClick={() => void handleUpdateUser()}
								disabled={updateUserMutation.isPending}
							>
								{updateUserMutation.isPending ? "Saving..." : "Save Changes"}
							</Button>
						</CardFooter>
					</Card>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<Github className="h-5 w-5" />
								GitHub Connection
							</CardTitle>
							<CardDescription>
								Connect your GitHub account to deploy projects
							</CardDescription>
						</CardHeader>
						<CardContent>
							{user?.hasGitHubAccount ? (
								<div className="flex items-center gap-3 p-4 bg-green-50 dark:bg-green-950 rounded-lg border border-green-200 dark:border-green-800">
									<CheckCircle className="h-5 w-5 text-green-600 dark:text-green-400 flex-shrink-0" />
									<div className="flex-1">
										<p className="text-sm font-medium text-green-900 dark:text-green-100">
											GitHub account connected
										</p>
										<p className="text-sm text-green-700 dark:text-green-300">
											You can create projects and deploy from your repositories
										</p>
									</div>
								</div>
							) : (
								<div className="space-y-4">
									<div className="flex items-center gap-3 p-4 bg-amber-50 dark:bg-amber-950 rounded-lg border border-amber-200 dark:border-amber-800">
										<XCircle className="h-5 w-5 text-amber-600 dark:text-amber-400 flex-shrink-0" />
										<div className="flex-1">
											<p className="text-sm font-medium text-amber-900 dark:text-amber-100">
												GitHub not connected
											</p>
											<p className="text-sm text-amber-700 dark:text-amber-300">
												Connect your GitHub account to create and deploy
												projects
											</p>
										</div>
									</div>
									<div>
										<p className="text-sm text-muted-foreground mb-3">
											Connecting GitHub will allow you to:
										</p>
										<ul className="text-sm space-y-1 text-muted-foreground ml-4">
											<li>• Access your repositories</li>
											<li>• Deploy your code automatically</li>
											<li>• Receive webhook notifications for updates</li>
										</ul>
									</div>
								</div>
							)}
						</CardContent>
						<CardFooter>
							{user?.hasGitHubAccount ? (
								<div className="space-y-3">
									<p className="text-sm text-muted-foreground">
										Your GitHub account is successfully linked to Ploy. If
										deployments fail with a GitHub authentication error, or a
										repository moved to another account or organization,
										reconnect it here.
									</p>
									<GitHubReconnectActions />
								</div>
							) : (
								<Button
									onClick={() => void handleConnectGitHub()}
									disabled={isConnectingGitHub}
								>
									{isConnectingGitHub ? (
										<>
											<Loader2 className="mr-2 h-4 w-4 animate-spin" />
											Connecting...
										</>
									) : (
										<>
											<Github className="mr-2 h-4 w-4" />
											Connect GitHub Account
										</>
									)}
								</Button>
							)}
						</CardFooter>
					</Card>
					<Card>
						<CardHeader>
							<CardTitle>Delete Account</CardTitle>
							<CardDescription>
								Permanently delete your account and all associated data
							</CardDescription>
						</CardHeader>
						<CardContent>
							<p className="text-muted-foreground text-sm">
								This action is irreversible. All your data, including API keys,
								usage history, and provider connections will be permanently
								deleted.
							</p>
						</CardContent>
						<CardFooter>
							<Button
								variant="destructive"
								onClick={handleDeleteAccount}
								disabled={deleteAccountMutation.isPending}
							>
								{deleteAccountMutation.isPending
									? "Deleting..."
									: "Delete Account"}
							</Button>
						</CardFooter>
					</Card>
				</div>
			</div>
		</div>
	);
}
