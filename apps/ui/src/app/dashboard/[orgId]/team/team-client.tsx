"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	MoreHorizontal,
	Trash2,
	UserCog,
	Mail,
	RefreshCw,
	X,
	Clock,
} from "lucide-react";
import { useState } from "react";

import { toast } from "@/components/ui/use-toast";
import { useAnalytics } from "@/lib/analytics";
import { useAppConfig } from "@/lib/config";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import { canManageOrganization } from "@meetploy/shared";
import {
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

import type { paths } from "@/lib/api/v1";

export type MembersResponse =
	paths["/orgs/{id}/members"]["get"]["responses"][200]["content"]["application/json"];

type Role = "owner" | "admin" | "developer" | "viewer";

const roleVariants: Record<Role, "purple" | "blue" | "success" | "default"> = {
	owner: "purple",
	admin: "blue",
	developer: "success",
	viewer: "default",
};

const roleLabels: Record<Role, string> = {
	owner: "Owner",
	admin: "Admin",
	developer: "Developer",
	viewer: "Viewer",
};

interface Invitation {
	id: string;
	email: string;
	role: Role;
	status: string;
	createdAt: string;
	expiresAt: string;
	invitedBy: {
		id: string;
		name: string | null;
		email: string;
	};
}

interface Props {
	orgId: string;
	initialMembersData: MembersResponse | null;
}

export function OrganizationTeamClient({ orgId, initialMembersData }: Props) {
	const { selectedOrganization } = useDashboardContext();
	const api = useApi();
	const { capture } = useAnalytics();
	const config = useAppConfig();
	const queryClient = useQueryClient();
	const [isInviteMemberOpen, setIsInviteMemberOpen] = useState(false);
	const [newMemberEmail, setNewMemberEmail] = useState("");
	const [newMemberRole, setNewMemberRole] = useState<Role>("developer");
	const [isChangeRoleOpen, setIsChangeRoleOpen] = useState(false);
	const [selectedMember, setSelectedMember] = useState<
		NonNullable<typeof data>["members"][0] | null
	>(null);
	const [newRole, setNewRole] = useState<Role>("developer");
	const [isInviting, setIsInviting] = useState(false);
	const [invitations, setInvitations] = useState<Invitation[]>([]);
	const [isLoadingInvitations, setIsLoadingInvitations] = useState(false);

	const { data, isLoading } = api.useQuery(
		"get",
		"/orgs/{id}/members",
		{
			params: {
				path: {
					id: orgId,
				},
			},
		},
		{
			enabled: !!orgId,
			initialData: initialMembersData ?? undefined,
		},
	);

	const currentUserRole = selectedOrganization?.userRole;

	const canManageMembers = canManageOrganization(currentUserRole);

	// Fetch invitations
	async function fetchInvitations() {
		if (!selectedOrganization?.id || !canManageMembers) {
			return;
		}

		setIsLoadingInvitations(true);
		try {
			const response = await fetch(
				`${config.apiUrl}/orgs/${selectedOrganization.id}/invitations`,
				{ credentials: "include" },
			);
			if (response.ok) {
				const data = await response.json();
				setInvitations(data.invitations);
			}
		} catch {
			// Silently fail
		} finally {
			setIsLoadingInvitations(false);
		}
	}

	// Load invitations when component mounts or org changes
	useState(() => {
		void fetchInvitations();
	});

	const updateMemberMutation = api.useMutation(
		"patch",
		"/orgs/{id}/members/{memberId}",
		{
			onSuccess: () => {
				void queryClient.invalidateQueries({
					queryKey: [
						"get",
						"/orgs/{id}/members",
						{ params: { path: { id: selectedOrganization?.id ?? "" } } },
					],
				});
				toast({
					title: "Success",
					description: "Member role updated successfully",
				});
			},
		},
	);

	const removeMemberMutation = api.useMutation(
		"delete",
		"/orgs/{id}/members/{memberId}",
		{
			onSuccess: () => {
				void queryClient.invalidateQueries({
					queryKey: [
						"get",
						"/orgs/{id}/members",
						{ params: { path: { id: selectedOrganization?.id ?? "" } } },
					],
				});
				toast({
					title: "Success",
					description: "Member removed successfully",
				});
			},
		},
	);

	const handleInviteMember = async () => {
		if (!newMemberEmail || !selectedOrganization?.id) {
			toast({
				title: "Error",
				description: "Please enter an email address",
				variant: "destructive",
			});
			return;
		}

		setIsInviting(true);
		try {
			const response = await fetch(
				`${config.apiUrl}/orgs/${selectedOrganization.id}/invitations`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					credentials: "include",
					body: JSON.stringify({
						email: newMemberEmail,
						role: newMemberRole,
					}),
				},
			);

			const data = await response.json();

			if (response.ok) {
				capture("team_member_invited", { role: newMemberRole });
				setIsInviteMemberOpen(false);
				setNewMemberEmail("");
				setNewMemberRole("developer");
				toast({
					title: "Success",
					description: "Invitation sent successfully",
				});
				void fetchInvitations();
			} else {
				toast({
					title: "Error",
					description: data.message ?? "Failed to send invitation",
					variant: "destructive",
				});
			}
		} catch {
			toast({
				title: "Error",
				description: "Failed to send invitation",
				variant: "destructive",
			});
		} finally {
			setIsInviting(false);
		}
	};

	const handleResendInvitation = async (invitationId: string) => {
		if (!selectedOrganization?.id) {
			return;
		}

		try {
			const response = await fetch(
				`${config.apiUrl}/orgs/${selectedOrganization.id}/invitations/${invitationId}/resend`,
				{
					method: "POST",
					credentials: "include",
				},
			);

			if (response.ok) {
				toast({
					title: "Success",
					description: "Invitation resent successfully",
				});
			} else {
				const data = await response.json();
				toast({
					title: "Error",
					description: data.message ?? "Failed to resend invitation",
					variant: "destructive",
				});
			}
		} catch {
			toast({
				title: "Error",
				description: "Failed to resend invitation",
				variant: "destructive",
			});
		}
	};

	const handleRevokeInvitation = async (invitationId: string) => {
		if (!selectedOrganization?.id) {
			return;
		}

		try {
			const response = await fetch(
				`${config.apiUrl}/orgs/${selectedOrganization.id}/invitations/${invitationId}`,
				{
					method: "DELETE",
					credentials: "include",
				},
			);

			if (response.ok) {
				toast({
					title: "Success",
					description: "Invitation revoked",
				});
				void fetchInvitations();
			} else {
				const data = await response.json();
				toast({
					title: "Error",
					description: data.message ?? "Failed to revoke invitation",
					variant: "destructive",
				});
			}
		} catch {
			toast({
				title: "Error",
				description: "Failed to revoke invitation",
				variant: "destructive",
			});
		}
	};

	const canModifyMember = (member: NonNullable<typeof data>["members"][0]) => {
		if (currentUserRole === "owner") {
			return true;
		}
		if (currentUserRole === "admin" && member.role !== "owner") {
			return true;
		}
		return false;
	};

	const handleOpenChangeRole = (
		member: NonNullable<typeof data>["members"][0],
	) => {
		setSelectedMember(member);
		setNewRole(member.role);
		setIsChangeRoleOpen(true);
	};

	const handleChangeRole = () => {
		if (!selectedMember || !selectedOrganization?.id) {
			return;
		}

		updateMemberMutation.mutate({
			params: {
				path: {
					id: selectedOrganization.id,
					memberId: selectedMember.id,
				},
			},
			body: {
				role: newRole,
			},
		});
		setIsChangeRoleOpen(false);
	};

	const getInitials = (name: string | null, email: string) => {
		if (name) {
			return name
				.split(" ")
				.map((n) => n[0])
				.join("")
				.toUpperCase()
				.slice(0, 2);
		}
		return email[0]?.toUpperCase() ?? "U";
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
							<DialogHeader>
								<DialogTitle>Invite Team Member</DialogTitle>
								<DialogDescription>
									Send an invitation email to add someone to your organization.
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
											setNewMemberRole(value as Role);
										}}
									>
										<SelectTrigger>
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											{currentUserRole === "owner" && (
												<SelectItem value="owner">Owner</SelectItem>
											)}
											<SelectItem value="admin">Admin</SelectItem>
											<SelectItem value="developer">Developer</SelectItem>
											<SelectItem value="viewer">Viewer</SelectItem>
										</SelectContent>
									</Select>
								</div>
							</div>
							<DialogFooter>
								<Button
									variant="outline"
									onClick={() => {
										setIsInviteMemberOpen(false);
									}}
								>
									Cancel
								</Button>
								<Button
									onClick={() => void handleInviteMember()}
									disabled={isInviting}
								>
									{isInviting ? "Sending..." : "Send Invitation"}
								</Button>
							</DialogFooter>
						</DialogContent>
					</Dialog>
				</div>

				{/* Pending Invitations */}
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
							{isLoadingInvitations ? (
								<div className="text-center py-4 text-muted-foreground">
									Loading invitations...
								</div>
							) : (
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
															onClick={() =>
																void handleResendInvitation(invitation.id)
															}
															title="Resend invitation"
														>
															<RefreshCw className="h-4 w-4" />
														</Button>
														<Button
															variant="ghost"
															size="icon"
															onClick={() =>
																void handleRevokeInvitation(invitation.id)
															}
															title="Revoke invitation"
														>
															<X className="h-4 w-4" />
														</Button>
													</div>
												</TableCell>
											</TableRow>
										))}
									</TableBody>
								</Table>
							)}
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
						{isLoading ? (
							<div className="text-center py-8 text-muted-foreground">
								Loading members...
							</div>
						) : data?.members.length === 0 ? (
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
									{data?.members.map((member) => (
										<TableRow key={member.id}>
											<TableCell>
												<div className="flex items-center gap-3">
													<Avatar className="h-8 w-8">
														<AvatarImage src={member.user.image ?? undefined} />
														<AvatarFallback>
															{getInitials(member.user.name, member.user.email)}
														</AvatarFallback>
													</Avatar>
													<div>
														<div className="font-medium">
															{member.user.name ?? member.user.email}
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
																disabled={
																	!canManageMembers || !canModifyMember(member)
																}
															/>
														}
													>
														<MoreHorizontal className="h-4 w-4" />
													</DropdownMenuTrigger>
													<DropdownMenuContent align="end">
														<DropdownMenuItem
															onClick={() => {
																handleOpenChangeRole(member);
															}}
														>
															<UserCog className="mr-2 h-4 w-4" />
															Change Role
														</DropdownMenuItem>
														<DropdownMenuItem
															className="text-destructive"
															onClick={() => {
																if (
																	confirm(
																		`Are you sure you want to remove ${member.user.name ?? member.user.email}?`,
																	)
																) {
																	capture("team_member_removed", {
																		role: member.role,
																	});
																	removeMemberMutation.mutate({
																		params: {
																			path: {
																				id: selectedOrganization?.id ?? "",
																				memberId: member.id,
																			},
																		},
																	});
																}
															}}
														>
															<Trash2 className="mr-2 h-4 w-4" />
															Remove
														</DropdownMenuItem>
													</DropdownMenuContent>
												</DropdownMenu>
											</TableCell>
										</TableRow>
									))}
								</TableBody>
							</Table>
						)}
					</CardContent>
				</Card>
			</div>

			{/* Change Role Dialog */}
			<Dialog open={isChangeRoleOpen} onOpenChange={setIsChangeRoleOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Change Member Role</DialogTitle>
						<DialogDescription>
							Update the role for{" "}
							{selectedMember?.user.name ?? selectedMember?.user.email}
						</DialogDescription>
					</DialogHeader>
					<div className="space-y-4 py-4">
						<div className="space-y-2">
							<Label htmlFor="change-role">Role</Label>
							<Select
								value={newRole}
								onValueChange={(value) => {
									setNewRole(value as Role);
								}}
							>
								<SelectTrigger>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{currentUserRole === "owner" && (
										<SelectItem value="owner">Owner</SelectItem>
									)}
									{(currentUserRole === "owner" ||
										currentUserRole === "admin") && (
										<SelectItem value="admin">Admin</SelectItem>
									)}
									<SelectItem value="developer">Developer</SelectItem>
									<SelectItem value="viewer">Viewer</SelectItem>
								</SelectContent>
							</Select>
						</div>
					</div>
					<DialogFooter>
						<Button
							variant="outline"
							onClick={() => {
								setIsChangeRoleOpen(false);
							}}
						>
							Cancel
						</Button>
						<Button
							onClick={handleChangeRole}
							disabled={updateMemberMutation.isPending}
						>
							{updateMemberMutation.isPending ? "Updating..." : "Update Role"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
