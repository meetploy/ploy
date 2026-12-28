"use client";

import {
	ChevronLeft,
	ChevronRight,
	History,
	MailCheck,
	Send,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useApi } from "@/lib/fetch-client";

import {
	Badge,
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Input,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@meetploy/storybook";

import { SignInRecordsDialog } from "./sign-in-records";

const PAGE_SIZE = 25;

const METHOD_LABELS: Record<string, string> = {
	password: "Password",
	passkey: "Passkey",
	google: "Google",
	apple: "Apple",
	github: "GitHub",
};

const dateFormatter = new Intl.DateTimeFormat("en-US", {
	dateStyle: "medium",
});

function formatCreatedAt(value: string): string {
	const date = new Date(
		value.includes("T") ? value : `${value.replace(" ", "T")}Z`,
	);
	return Number.isNaN(date.getTime()) ? value : dateFormatter.format(date);
}

/**
 * The project's auth users, newest first. Owners and admins can resend the
 * verification email or mark an address verified, which also lets a user the
 * sign-up screening refused in.
 */
export function UsersPanel({
	orgId,
	authBindingId,
	canManage,
	signInRecordsEnabled,
}: {
	orgId: string;
	authBindingId: string;
	canManage: boolean;
	signInRecordsEnabled: boolean;
}) {
	const api = useApi();
	const [search, setSearch] = useState("");
	const [offset, setOffset] = useState(0);
	const [signInsOf, setSignInsOf] = useState<{
		id: string;
		email: string;
	} | null>(null);
	const debouncedSearch = useDebouncedValue(search.trim(), 300);

	const { data, isLoading, isFetching, error, refetch } = api.useQuery(
		"get",
		"/orgs/{id}/auth-bindings/{authBindingId}/users",
		{
			params: {
				path: { id: orgId, authBindingId },
				query: {
					search: debouncedSearch || undefined,
					limit: PAGE_SIZE,
					offset,
				},
			},
		},
	);

	const resend = api.useMutation(
		"post",
		"/orgs/{id}/auth-bindings/{authBindingId}/users/{userId}/verification-email",
		{
			onSuccess: async () => {
				toast.success("Verification email sent");
				await refetch();
			},
			onError: (err) => {
				toast.error(err?.message || "Could not send the email");
			},
		},
	);
	const verify = api.useMutation(
		"post",
		"/orgs/{id}/auth-bindings/{authBindingId}/users/{userId}/verify",
		{
			onSuccess: async () => {
				toast.success("Email marked verified");
				await refetch();
			},
			onError: (err) => {
				toast.error(err?.message || "Could not verify the email");
			},
		},
	);

	const users = data?.users ?? [];
	const emailUnavailableReason = data?.emailUnavailableReason ?? null;
	const busy = resend.isPending || verify.isPending;
	const userPath = (userId: string) => ({
		params: { path: { id: orgId, authBindingId, userId } },
	});

	return (
		<Card>
			<CardHeader>
				<CardTitle>Users</CardTitle>
				<CardDescription>
					Newest first. To let in someone whose sign-up was refused, add their
					address to the allowed sign-up emails, or resend the verification
					email to an account that exists.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-4">
				<Input
					aria-label="Search users by email"
					placeholder="Search by email"
					value={search}
					onChange={(e) => {
						setSearch(e.target.value);
						setOffset(0);
					}}
					className="max-w-sm"
				/>
				{canManage && emailUnavailableReason && (
					<p className="text-sm text-muted-foreground">
						Verification emails can&apos;t be sent: {emailUnavailableReason}
					</p>
				)}
				{error ? (
					<p className="text-sm text-destructive">
						{error.message || "Could not load users."}
					</p>
				) : isLoading ? (
					<p className="text-sm text-muted-foreground">Loading users...</p>
				) : users.length === 0 ? (
					<p className="text-sm text-muted-foreground">
						{debouncedSearch ? "No users match this search." : "No users yet."}
					</p>
				) : (
					<div
						className={isFetching ? "opacity-60 transition-opacity" : undefined}
						aria-busy={isFetching}
					>
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Email</TableHead>
									<TableHead>Created</TableHead>
									<TableHead>Status</TableHead>
									<TableHead>Sign-in methods</TableHead>
									{canManage && (
										<TableHead className="text-right">Actions</TableHead>
									)}
								</TableRow>
							</TableHeader>
							<TableBody>
								{users.map((user) => (
									<TableRow key={user.id}>
										<TableCell className="max-w-[260px] truncate font-mono text-xs">
											{user.email}
										</TableCell>
										<TableCell className="whitespace-nowrap text-sm">
											{formatCreatedAt(user.createdAt)}
										</TableCell>
										<TableCell>
											<div className="flex flex-wrap gap-1">
												<Badge
													variant={user.emailVerified ? "secondary" : "outline"}
												>
													{user.emailVerified ? "Verified" : "Unverified"}
												</Badge>
												{user.screeningExempt && (
													<Badge variant="outline">Screening exempt</Badge>
												)}
											</div>
										</TableCell>
										<TableCell className="text-sm text-muted-foreground">
											{user.signInMethods
												.map((method) => METHOD_LABELS[method] ?? method)
												.join(", ") || "-"}
										</TableCell>
										{canManage && (
											<TableCell className="text-right">
												<div className="flex justify-end gap-2">
													{signInRecordsEnabled && (
														<Button
															variant="outline"
															size="sm"
															onClick={() => {
																setSignInsOf(user);
															}}
														>
															<History className="mr-1.5 h-3.5 w-3.5" />
															Sign-ins
														</Button>
													)}
													{!user.emailVerified && (
														<>
															<Button
																variant="outline"
																size="sm"
																disabled={
																	busy || Boolean(emailUnavailableReason)
																}
																title={
																	emailUnavailableReason ??
																	"Email the verification link again; the user can open it from any network"
																}
																onClick={() => {
																	resend.mutate(userPath(user.id));
																}}
															>
																<Send className="mr-1.5 h-3.5 w-3.5" />
																Resend verification
															</Button>
															<Button
																variant="outline"
																size="sm"
																disabled={busy}
																title="Mark the address verified without sending an email"
																onClick={() => {
																	verify.mutate(userPath(user.id));
																}}
															>
																<MailCheck className="mr-1.5 h-3.5 w-3.5" />
																Mark verified
															</Button>
														</>
													)}
												</div>
											</TableCell>
										)}
									</TableRow>
								))}
							</TableBody>
						</Table>
					</div>
				)}
				{(offset > 0 || data?.hasMore) && (
					<div className="flex items-center justify-end gap-2">
						<Button
							variant="outline"
							size="sm"
							disabled={offset === 0 || isFetching}
							onClick={() => {
								setOffset(Math.max(0, offset - PAGE_SIZE));
							}}
						>
							<ChevronLeft className="mr-1 h-4 w-4" />
							Previous
						</Button>
						<Button
							variant="outline"
							size="sm"
							disabled={!data?.hasMore || isFetching}
							onClick={() => {
								setOffset(offset + PAGE_SIZE);
							}}
						>
							Next
							<ChevronRight className="ml-1 h-4 w-4" />
						</Button>
					</div>
				)}
				{signInsOf && (
					<SignInRecordsDialog
						key={signInsOf.id}
						orgId={orgId}
						authBindingId={authBindingId}
						user={signInsOf}
						onClose={() => {
							setSignInsOf(null);
						}}
					/>
				)}
			</CardContent>
		</Card>
	);
}
