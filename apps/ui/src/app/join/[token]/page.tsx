"use client";

import { Loader2, CheckCircle, XCircle, Github } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { toast } from "@/components/ui/use-toast";
import { useUser } from "@/hooks/useUser";
import { setOrgInvitationCookie } from "@/lib/actions/org-invitation";
import { useAnalytics } from "@/lib/analytics";
import { useAuth } from "@/lib/auth-client";
import { useAppConfig } from "@/lib/config";
import { toAbsoluteCallbackUrl } from "@/lib/safe-callback-url";

import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@meetploy/storybook";

interface InvitationData {
	id: string;
	email: string;
	role: string;
	status: string;
	expiresAt: string;
	organization: {
		id: string;
		name: string;
	};
	invitedBy: {
		name: string | null;
	};
}

interface InvitationResponse {
	invitation: InvitationData;
	isExpired: boolean;
	isAuthenticated: boolean;
	userEmail: string | null;
}

export default function JoinPage() {
	const params = useParams();
	const router = useRouter();
	const config = useAppConfig();
	const { capture } = useAnalytics();
	const { signIn } = useAuth();
	const token = params.token as string;

	const [isLoading, setIsLoading] = useState(true);
	const [isAccepting, setIsAccepting] = useState(false);
	const [isGitHubLoading, setIsGitHubLoading] = useState(false);
	const [invitation, setInvitation] = useState<InvitationData | null>(null);
	const [isExpired, setIsExpired] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const { user } = useUser();

	useEffect(() => {
		async function fetchInvitation() {
			try {
				const response = await fetch(`${config.apiUrl}/invitations/${token}`, {
					credentials: "include",
				});

				if (!response.ok) {
					if (response.status === 404) {
						setError("This invitation link is invalid or has been revoked.");
					} else {
						setError("Failed to load invitation details.");
					}
					return;
				}

				const data: InvitationResponse = await response.json();
				setInvitation(data.invitation);
				setIsExpired(data.isExpired);
			} catch {
				setError("Failed to load invitation details.");
			} finally {
				setIsLoading(false);
			}
		}

		void fetchInvitation();
	}, [token, config.apiUrl]);

	async function handleAccept() {
		setIsAccepting(true);
		try {
			const response = await fetch(
				`${config.apiUrl}/invitations/${token}/accept`,
				{
					method: "POST",
					credentials: "include",
				},
			);

			const data = await response.json();

			if (response.ok) {
				capture("team_invite_accepted", { role: invitation?.role });
				toast({
					title: "Invitation accepted",
					description: `You are now a member of ${invitation?.organization.name}`,
				});
				router.push(`/dashboard/${data.organizationId}`);
			} else if (response.status === 401) {
				// User needs to sign in first - redirect to login with return URL
				router.push(`/login?redirect=/join/${token}`);
			} else {
				toast({
					title: data.message || "Failed to accept invitation",
					variant: "destructive",
				});
			}
		} catch {
			toast({
				title: "Failed to accept invitation",
				variant: "destructive",
			});
		} finally {
			setIsAccepting(false);
		}
	}

	async function handleGitHubSignIn() {
		setIsGitHubLoading(true);
		try {
			// Set the org invitation cookie on the server before redirecting
			await setOrgInvitationCookie(token);
			await signIn.social({
				provider: "github",
				callbackURL: toAbsoluteCallbackUrl(
					`/join/${token}`,
					window.location.origin,
				),
			});
		} catch (error: unknown) {
			toast({
				title: (error as Error)?.message || "Failed to sign in with GitHub",
				variant: "destructive",
			});
			setIsGitHubLoading(false);
		}
	}

	if (isLoading) {
		return (
			<div className="flex h-screen w-screen items-center justify-center">
				<Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
			</div>
		);
	}

	if (error || !invitation) {
		return (
			<div className="px-4 sm:px-0 max-w-[64rem] mx-auto flex h-screen w-screen flex-col items-center justify-center">
				<Card className="w-full max-w-md">
					<CardHeader className="text-center">
						<div className="mx-auto mb-4">
							<XCircle className="h-12 w-12 text-destructive" />
						</div>
						<CardTitle>Invalid Invitation</CardTitle>
						<CardDescription>
							{error || "This invitation link is invalid or has been revoked."}
						</CardDescription>
					</CardHeader>
					<CardContent className="space-y-4">
						<Button
							className="w-full"
							render={<Link prefetch={true} href="/login" />}
						>
							Go to Login
						</Button>
					</CardContent>
				</Card>
			</div>
		);
	}

	if (isExpired) {
		return (
			<div className="px-4 sm:px-0 max-w-[64rem] mx-auto flex h-screen w-screen flex-col items-center justify-center">
				<Card className="w-full max-w-md">
					<CardHeader className="text-center">
						<div className="mx-auto mb-4">
							<XCircle className="h-12 w-12 text-destructive" />
						</div>
						<CardTitle>Invitation Expired</CardTitle>
						<CardDescription>
							This invitation has expired or has already been used. Please
							contact the organization admin for a new invitation.
						</CardDescription>
					</CardHeader>
					<CardContent className="space-y-4">
						<Button
							className="w-full"
							render={<Link prefetch={true} href="/login" />}
						>
							Go to Login
						</Button>
					</CardContent>
				</Card>
			</div>
		);
	}

	const roleDisplay =
		invitation.role.charAt(0).toUpperCase() + invitation.role.slice(1);

	return (
		<div className="px-4 sm:px-0 max-w-[64rem] mx-auto flex h-screen w-screen flex-col items-center justify-center">
			<Card className="w-full max-w-md">
				<CardHeader className="text-center">
					<div className="mx-auto mb-4">
						<CheckCircle className="h-12 w-12 text-primary" />
					</div>
					<CardTitle>You&apos;re Invited!</CardTitle>
					<CardDescription>
						{invitation.invitedBy.name || "Someone"} has invited you to join{" "}
						<strong>{invitation.organization.name}</strong> as a{" "}
						<strong>{roleDisplay}</strong>.
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-4">
					{user ? (
						<>
							<p className="text-sm text-muted-foreground text-center">
								Signed in as <strong>{user.email}</strong>
							</p>
							<Button
								onClick={handleAccept}
								className="w-full"
								disabled={isAccepting}
							>
								{isAccepting ? (
									<>
										<Loader2 className="mr-2 h-4 w-4 animate-spin" />
										Accepting...
									</>
								) : (
									"Accept Invitation"
								)}
							</Button>
						</>
					) : (
						<>
							<p className="text-sm text-muted-foreground text-center">
								Sign in or create an account to accept this invitation.
							</p>
							<div className="space-y-3">
								<Button
									className="w-full"
									render={
										<Link
											prefetch={true}
											href={`/login?redirect=/join/${token}`}
										/>
									}
								>
									Sign in to accept
								</Button>
								<Button
									variant="outline"
									onClick={handleGitHubSignIn}
									className="w-full"
									disabled={isGitHubLoading}
								>
									{isGitHubLoading ? (
										<Loader2 className="mr-2 h-4 w-4 animate-spin" />
									) : (
										<Github className="mr-2 h-4 w-4" />
									)}
									Continue with GitHub
								</Button>
								<div className="relative">
									<div className="absolute inset-0 flex items-center">
										<span className="w-full border-t" />
									</div>
									<div className="relative flex justify-center text-xs uppercase">
										<span className="bg-background px-2 text-muted-foreground">
											Or
										</span>
									</div>
								</div>
								<Button
									variant="outline"
									className="w-full"
									render={
										<Link
											prefetch={true}
											href={`/signup?invitation=${token}`}
										/>
									}
								>
									Create an account
								</Button>
							</div>
						</>
					)}
				</CardContent>
			</Card>
		</div>
	);
}
