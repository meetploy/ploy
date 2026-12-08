"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	Clock,
	Mail,
	MoreHorizontal,
	RefreshCw,
	Trash2,
	UserCog,
	X,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { toast } from "@/components/ui/use-toast";
import { useUser } from "@/hooks/useUser";
import { useAnalytics } from "@/lib/analytics";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import { canManageOrganization } from "@meetploy/shared";
import {
	AlertDialog,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	Avatar,
	AvatarFallback,
	AvatarImage,
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
	Input,
	Label,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	Tag,
} from "@meetploy/storybook";

import {
	assignableRoles,
	memberActionState,
	type TeamRole,
	isSoleOwner,
} from "./team-permissions";

import type { paths } from "@/lib/api/v1";

export type MembersResponse =
	paths["/orgs/{id}/members"]["get"]["responses"][200]["content"]["application/json"];

type Member = MembersResponse["members"][number];

type Invitation =
	paths["/orgs/{id}/invitations"]["get"]["responses"][200]["content"]["application/json"]["invitations"][number];

const roleVariants: Record<
	TeamRole,
	"purple" | "blue" | "success" | "default"
> = {
	owner: "purple",
	admin: "blue",
	developer: "success",
	viewer: "default",
};

const roleLabels: Record<TeamRole, string> = {
	owner: "Owner",
	admin: "Admin",
	developer: "Developer",
	viewer: "Viewer",
};

function memberName(member: Member): string {
	return member.user.name ?? member.user.email;
}

function getInitials(name: string | null, email: string): string {
	if (name) {
		return name
			.split(" ")
			.map((n) => n[0])
			.join("")
			.toUpperCase()
			.slice(0, 2);
	}
	return email[0]?.toUpperCase() ?? "U";
}

interface Props {
	orgId: string;
	initialMembersData: MembersResponse | null;
}

export function OrganizationTeamClient({ orgId, initialMembersData }: Props) {
	const { selectedOrganization } = useDashboardContext();
	const { user } = useUser();
	const api = useApi();
	const router = useRouter();
	const { capture } = useAnalytics();
	const queryClient = useQueryClient();
	const [isInviteMemberOpen, setIsInviteMemberOpen] = useState(false);
	const [newMemberEmail, setNewMemberEmail] = useState("");
	const [newMemberRole, setNewMemberRole] = useState<TeamRole>("developer");
	const [roleTarget, setRoleTarget] = useState<Member | null>(null);
	const [newRole, setNewRole] = useState<TeamRole>("developer");
	const [removeTarget, setRemoveTarget] = useState<Member | null>(null);
	const [revokeTarget, setRevokeTarget] = useState<Invitation | null>(null);

	const currentUserRole = selectedOrganization?.userRole;
	const canManageMembers = canManageOrganization(currentUserRole);
	const roleOptions = assignableRoles(currentUserRole);
	const orgParams = { path: { id: orgId } };
	const removingSelf = !!removeTarget && removeTarget.user.id === user?.id;

	const membersQuery = api.useQuery(
		"get",
		"/orgs/{id}/members",
		{ params: orgParams },
		{ initialData: initialMembersData ?? undefined },
	);
	const members = membersQuery.data?.members ?? [];

	const invitationsQuery = api.useQuery(
		"get",
		"/orgs/{id}/invitations",
		{ params: orgParams },
		{ enabled: canManageMembers },
	);
	const invitations = invitationsQuery.data?.invitations ?? [];

	const refetch = (path: "/orgs/{id}/members" | "/orgs/{id}/invitations") =>
		queryClient.invalidateQueries({
			queryKey: api.queryOptions("get", path, { params: orgParams }).queryKey,
		});

	const refetchOwnMembership = () =>
		Promise.all(
			[
				api.queryOptions("get", "/orgs").queryKey,
				api.queryOptions("get", "/user/me").queryKey,
			].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
		);

	const inviteMutation = api.useMutation("post", "/orgs/{id}/invitations", {
		onSuccess: (_data, variables) => {
			capture("team_member_invited", {
				role: variables.body?.role ?? newMemberRole,
			});
			setIsInviteMemberOpen(false);
			setNewMemberEmail("");
			setNewMemberRole("developer");
			toast({ title: "Invitation sent" });
			void refetch("/orgs/{id}/invitations");
		},
	});

	const resendInvitationMutation = api.useMutation(
		"post",
		"/orgs/{id}/invitations/{invitationId}/resend",
		{
			onSuccess: () => {
				toast({ title: "Invitation resent" });
			},
		},
	);

	const revokeInvitationMutation = api.useMutation(
		"delete",
		"/orgs/{id}/invitations/{invitationId}",
		{
			onSuccess: () => {
				setRevokeTarget(null);
				toast({ title: "Invitation revoked" });
			},
			onSettled: () => refetch("/orgs/{id}/invitations"),
		},
	);

	const updateMemberMutation = api.useMutation(
		"patch",
		"/orgs/{id}/members/{memberId}",
		{
			onSuccess: () => {
				setRoleTarget(null);
				toast({ title: "Member role updated" });
			},
			onSettled: () => refetch("/orgs/{id}/members"),
		},
	);

	const removeMemberMutation = api.useMutation(
		"delete",
		"/orgs/{id}/members/{memberId}",
		{
			onSettled: () => refetch("/orgs/{id}/members"),
		},
	);

	const handleInviteMember = () => {
		const email = newMemberEmail.trim();
		if (!email) {
			toast({
				title: "Error",
				description: "Please enter an email address",
				variant: "destructive",
			});
			return;
		}
		inviteMutation.mutate({
			params: orgParams,
			body: { email, role: newMemberRole },
		});
	};

	const handleChangeRole = () => {
		if (!roleTarget) {
			return;
		}
		const changingOwnRole = roleTarget.user.id === user?.id;
		updateMemberMutation.mutate(
			{
				params: { path: { id: orgId, memberId: roleTarget.id } },
				body: { role: newRole },
			},
			{
				onSuccess: () => {
					if (changingOwnRole) {
						void refetchOwnMembership();
					}
				},
			},
		);
	};

	const handleRemoveMember = () => {
		if (!removeTarget) {
			return;
		}
		const member = removeTarget;
		const leaving = removingSelf;
		removeMemberMutation.mutate(
			{ params: { path: { id: orgId, memberId: member.id } } },
			{
				onSuccess: () => {
					capture("team_member_removed", { role: member.role });
					setRemoveTarget(null);
					if (leaving) {
						toast({ title: "You left the organization" });
						void refetchOwnMembership();
						router.push("/dashboard");
						return;
					}
					toast({ title: `${memberName(member)} removed` });
				},
			},
		);
	};

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex flex-col md:flex-row items-center justify-between space-y-2">
					<div>
						<h1 className="text-3xl font-bold tracking-tight">Team</h1>
						<p className="text-sm text-muted-foreground mt-1">
							Manage team members for{" "}
							{selectedOrganization?.name ?? "your organization"}
						</p>
					</div>
					<Dialog
						open={isInviteMemberOpen}
						onOpenChange={setIsInviteMemberOpen}
					>
						<DialogTrigger render={<Button disabled={!canManageMembers} />}>
							<Mail className="mr-2 h-4 w-4" />
							Invite Member
						</DialogTrigger>
						<DialogContent>
							<form
								onSubmit={(event) => {
									event.preventDefault();
									handleInviteMember();
								}}
							>
								<DialogHeader>
									<DialogTitle>Invite Team Member</DialogTitle>
									<DialogDescription>
										Send an invitation email to add someone to your
										organization.
									</DialogDescription>
								</DialogHeader>
								<div className="space-y-4 py-4">
									<div className="space-y-2">
										<Label htmlFor="email">Email</Label>
										<Input
											id="email"
											type="email"
											placeholder="user@example.com"
											value={newMemberEmail}
											onChange={(e) => {
												setNewMemberEmail(e.target.value);
											}}
										/>
									</div>
									<div className="space-y-2">
										<Label htmlFor="role">Role</Label>
										<Select
											value={newMemberRole}
											onValueChange={(value) => {
												setNewMemberRole(value as TeamRole);
											}}
										>
											<SelectTrigger id="role">
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												{roleOptions.map((role) => (
													<SelectItem key={role} value={role}>
														{roleLabels[role]}
													</SelectItem>
												))}
											</SelectContent>
										</Select>
									</div>
								</div>
								<DialogFooter>
									<Button
										type="button"
										variant="outline"
										onClick={() => {
											setIsInviteMemberOpen(false);
										}}
									>
										Cancel
									</Button>
									<Button type="submit" disabled={inviteMutation.isPending}>
										{inviteMutation.isPending
											? "Sending..."
											: "Send Invitation"}
									</Button>
								</DialogFooter>
							</form>
						</DialogContent>
					</Dialog>
				</div>

				{canManageMembers && invitationsQuery.isError && (
					<Card>
						<CardContent className="flex flex-wrap items-center justify-between gap-2 py-4 text-sm text-muted-foreground">
							Pending invitations could not be loaded.
							<Button
								variant="outline"
								size="sm"
								onClick={() => void invitationsQuery.refetch()}
							>
								Retry
							</Button>
						</CardContent>
					</Card>
				)}

				{canManageMembers && invitations.length > 0 && (
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<Clock className="h-5 w-5" />
								Pending Invitations
							</CardTitle>
							<CardDescription>
								Invitations waiting to be accepted
							</CardDescription>
						</CardHeader>
						<CardContent>
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead>Email</TableHead>
										<TableHead>Role</TableHead>
										<TableHead>Sent</TableHead>
										<TableHead>Expires</TableHead>
										<TableHead className="w-[100px]">Actions</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody>
									{invitations.map((invitation) => (
										<TableRow key={invitation.id}>
											<TableCell className="font-medium">
												{invitation.email}
											</TableCell>
											<TableCell>
												<Tag variant={roleVariants[invitation.role]}>
													{roleLabels[invitation.role]}
												</Tag>
											</TableCell>
											<TableCell className="text-muted-foreground">
												{new Date(invitation.createdAt).toLocaleDateString()}
											</TableCell>
											<TableCell className="text-muted-foreground">
												{new Date(invitation.expiresAt).toLocaleDateString()}
											</TableCell>
											<TableCell>
												<div className="flex items-center gap-1">
													<Button
														variant="ghost"
														size="icon"
														disabled={resendInvitationMutation.isPending}
														onClick={() =>
															resendInvitationMutation.mutate({
																params: {
																	path: {
																		id: orgId,
																		invitationId: invitation.id,
																	},
																},
															})
														}
														title="Resend invitation"
														aria-label={`Resend invitation to ${invitation.email}`}
													>
														<RefreshCw className="h-4 w-4" />
													</Button>
													<Button
														variant="ghost"
														size="icon"
														onClick={() => setRevokeTarget(invitation)}
														title="Revoke invitation"
														aria-label={`Revoke invitation to ${invitation.email}`}
													>
														<X className="h-4 w-4" />
													</Button>
												</div>
											</TableCell>
										</TableRow>
									))}
								</TableBody>
							</Table>
						</CardContent>
					</Card>
				)}

				<Card>
					<CardHeader>
						<CardTitle>Team Members</CardTitle>
						<CardDescription>
							View and manage members of your organization
						</CardDescription>
					</CardHeader>
					<CardContent>
						{membersQuery.isLoading ? (
							<div className="text-center py-8 text-muted-foreground">
								Loading members...
							</div>
						) : membersQuery.isError ? (
							<div className="flex flex-col items-center gap-2 py-8 text-muted-foreground">
								Members could not be loaded.
								<Button
									variant="outline"
									size="sm"
									onClick={() => void membersQuery.refetch()}
								>
									Retry
								</Button>
							</div>
						) : members.length === 0 ? (
							<div className="text-center py-8 text-muted-foreground">
								No members found
							</div>
						) : (
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead>Member</TableHead>
										<TableHead>Role</TableHead>
										<TableHead>Joined</TableHead>
										<TableHead className="w-[50px]" />
									</TableRow>
								</TableHeader>
								<TableBody>
									{members.map((member) => {
										const actions = memberActionState(
											currentUserRole,
											member,
											members,
										);
										const isSelf = member.user.id === user?.id;
										return (
											<TableRow key={member.id}>
												<TableCell>
													<div className="flex items-center gap-3">
														<Avatar className="h-8 w-8">
															<AvatarImage
																src={member.user.image ?? undefined}
															/>
															<AvatarFallback>
																{getInitials(
																	member.user.name,
																	member.user.email,
																)}
															</AvatarFallback>
														</Avatar>
														<div>
															<div className="font-medium">
																{memberName(member)}
																{isSelf && (
																	<span className="ml-2 text-xs font-normal text-muted-foreground">
																		(you)
																	</span>
																)}
															</div>
															{member.user.name && (
																<div className="text-sm text-muted-foreground">
																	{member.user.email}
																</div>
															)}
														</div>
													</div>
												</TableCell>
												<TableCell>
													<Tag variant={roleVariants[member.role]}>
														{roleLabels[member.role]}
													</Tag>
												</TableCell>
												<TableCell className="text-muted-foreground">
													{new Date(member.createdAt).toLocaleDateString()}
												</TableCell>
												<TableCell>
													<DropdownMenu>
														<DropdownMenuTrigger
															render={
																<Button
																	variant="ghost"
																	size="icon"
																	aria-label={`Manage ${memberName(member)}`}
																	title={actions.lockedReason ?? undefined}
																	disabled={
																		!actions.canChangeRole && !actions.canRemove
																	}
																/>
															}
														>
															<MoreHorizontal className="h-4 w-4" />
														</DropdownMenuTrigger>
														<DropdownMenuContent align="end">
															<DropdownMenuItem
																disabled={!actions.canChangeRole}
																onClick={() => {
																	setRoleTarget(member);
																	setNewRole(member.role);
																}}
															>
																<UserCog className="mr-2 h-4 w-4" />
																Change Role
															</DropdownMenuItem>
															<DropdownMenuItem
																className="text-destructive"
																disabled={!actions.canRemove}
																onClick={() => setRemoveTarget(member)}
															>
																<Trash2 className="mr-2 h-4 w-4" />
																{isSelf ? "Leave organization" : "Remove"}
															</DropdownMenuItem>
														</DropdownMenuContent>
													</DropdownMenu>
												</TableCell>
											</TableRow>
										);
									})}
								</TableBody>
							</Table>
						)}
						{currentUserRole === "owner" &&
							members.some((member) => isSoleOwner(member, members)) && (
								<p className="mt-4 text-sm text-muted-foreground">
									The only owner cannot be removed or demoted. Make another
									member an owner first.
								</p>
							)}
					</CardContent>
				</Card>
			</div>

			<Dialog
				open={!!roleTarget}
				onOpenChange={(open) => {
					if (!open) {
						setRoleTarget(null);
					}
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Change Member Role</DialogTitle>
						<DialogDescription>
							Update the role for {roleTarget ? memberName(roleTarget) : ""}
						</DialogDescription>
					</DialogHeader>
					<div className="space-y-4 py-4">
						<div className="space-y-2">
							<Label htmlFor="change-role">Role</Label>
							<Select
								value={newRole}
								onValueChange={(value) => {
									setNewRole(value as TeamRole);
								}}
							>
								<SelectTrigger id="change-role">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{roleOptions.map((role) => (
										<SelectItem key={role} value={role}>
											{roleLabels[role]}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					</div>
					<DialogFooter>
						<Button
							variant="outline"
							onClick={() => {
								setRoleTarget(null);
							}}
						>
							Cancel
						</Button>
						<Button
							onClick={handleChangeRole}
							disabled={
								updateMemberMutation.isPending || newRole === roleTarget?.role
							}
						>
							{updateMemberMutation.isPending ? "Updating..." : "Update Role"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<AlertDialog
				open={!!removeTarget}
				onOpenChange={(open) => {
					if (!open) {
						setRemoveTarget(null);
					}
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{removingSelf
								? "Leave this organization?"
								: `Remove ${removeTarget ? memberName(removeTarget) : ""}?`}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{removingSelf
								? "You lose access to its projects immediately. An owner or admin has to invite you again to rejoin."
								: "They lose access to this organization and its projects immediately. You can invite them again later."}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel disabled={removeMemberMutation.isPending}>
							Cancel
						</AlertDialogCancel>
						<Button
							variant="destructive"
							disabled={removeMemberMutation.isPending}
							onClick={handleRemoveMember}
						>
							{removeMemberMutation.isPending
								? "Removing..."
								: removingSelf
									? "Leave"
									: "Remove"}
						</Button>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>

			<AlertDialog
				open={!!revokeTarget}
				onOpenChange={(open) => {
					if (!open) {
						setRevokeTarget(null);
					}
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Revoke invitation?</AlertDialogTitle>
						<AlertDialogDescription>
							The invitation link sent to {revokeTarget?.email} stops working.
							You can invite them again later.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel disabled={revokeInvitationMutation.isPending}>
							Cancel
						</AlertDialogCancel>
						<Button
							variant="destructive"
							disabled={revokeInvitationMutation.isPending}
							onClick={() => {
								if (!revokeTarget) {
									return;
								}
								revokeInvitationMutation.mutate({
									params: {
										path: { id: orgId, invitationId: revokeTarget.id },
									},
								});
							}}
						>
							{revokeInvitationMutation.isPending ? "Revoking..." : "Revoke"}
						</Button>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}
