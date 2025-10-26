"use client";

import { useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Plus, Trash2, UserCog } from "lucide-react";
import { useState } from "react";

import { Avatar, AvatarFallback, AvatarImage } from "@/lib/components/avatar";
import { Badge } from "@/lib/components/badge";
import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/lib/components/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/lib/components/dropdown-menu";
import { Input } from "@/lib/components/input";
import { Label } from "@/lib/components/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/lib/components/select";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/lib/components/table";
import { toast } from "@/lib/components/use-toast";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

type Role = "owner" | "admin" | "developer" | "viewer";

const roleColors: Record<Role, string> = {
	owner: "bg-purple-100 text-purple-800",
	admin: "bg-blue-100 text-blue-800",
	developer: "bg-green-100 text-green-800",
	viewer: "bg-gray-100 text-gray-800",
};

const roleLabels: Record<Role, string> = {
	owner: "Owner",
	admin: "Admin",
	developer: "Developer",
	viewer: "Viewer",
};

export default function OrganizationTeam() {
	const { selectedOrganization } = useDashboardContext();
	const api = useApi();
	const queryClient = useQueryClient();
	const [isAddMemberOpen, setIsAddMemberOpen] = useState(false);
	const [newMemberEmail, setNewMemberEmail] = useState("");
	const [newMemberRole, setNewMemberRole] = useState<Role>("developer");
	const [isChangeRoleOpen, setIsChangeRoleOpen] = useState(false);
	const [selectedMember, setSelectedMember] = useState<
		NonNullable<typeof data>["members"][0] | null
	>(null);
	const [newRole, setNewRole] = useState<Role>("developer");

	const { data, isLoading } = api.useQuery(
		"get",
		"/orgs/{id}/members",
		{
			params: {
				path: {
					id: selectedOrganization?.id ?? "",
				},
			},
		},
		{
			enabled: !!selectedOrganization?.id,
		},
	);

	const currentUserRole = selectedOrganization?.userRole;

	const canManageMembers =
		currentUserRole === "owner" || currentUserRole === "admin";

	const addMemberMutation = api.useMutation("post", "/orgs/{id}/members", {
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: [
					"get",
					"/orgs/{id}/members",
					{ params: { path: { id: selectedOrganization?.id ?? "" } } },
				],
			});
			setIsAddMemberOpen(false);
			setNewMemberEmail("");
			setNewMemberRole("developer");
			toast({
				title: "Success",
				description: "Member added successfully",
			});
		},
		onError: (error: any) => {
			const errorMessage =
				error?.error?.message ||
				error?.message ||
				(error instanceof Error ? error.message : "An unknown error occurred.");
			toast({ title: errorMessage, variant: "destructive" });
		},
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
			onError: (error: any) => {
				const errorMessage =
					error?.error?.message ||
					error?.message ||
					(error instanceof Error
						? error.message
						: "An unknown error occurred.");
				toast({ title: errorMessage, variant: "destructive" });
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
			onError: (error: any) => {
				const errorMessage =
					error?.error?.message ||
					error?.message ||
					(error instanceof Error
						? error.message
						: "An unknown error occurred.");
				toast({ title: errorMessage, variant: "destructive" });
			},
		},
	);

	const handleAddMember = () => {
		if (!newMemberEmail || !selectedOrganization?.id) {
			toast({
				title: "Error",
				description: "Please enter an email address",
				variant: "destructive",
			});
			return;
		}
		addMemberMutation.mutate({
			params: {
				path: {
					id: selectedOrganization.id,
				},
			},
			body: {
				email: newMemberEmail,
				role: newMemberRole,
			},
		});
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
		return email[0]?.toUpperCase() || "U";
	};

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 p-4 pt-6 md:p-8">
				<div className="flex flex-col md:flex-row items-center justify-between space-y-2">
					<div>
						<h1 className="text-3xl font-bold tracking-tight">Team</h1>
						<p className="text-sm text-muted-foreground mt-1">
							Manage team members for{" "}
							{selectedOrganization?.name || "your organization"}
						</p>
					</div>
					<Dialog open={isAddMemberOpen} onOpenChange={setIsAddMemberOpen}>
						<DialogTrigger asChild>
							<Button disabled={!canManageMembers}>
								<Plus className="mr-2 h-4 w-4" />
								Add Member
							</Button>
						</DialogTrigger>
						<DialogContent>
							<DialogHeader>
								<DialogTitle>Add Team Member</DialogTitle>
								<DialogDescription>
									Invite a user to join your organization. They must have an
									existing account.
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
										onChange={(e) => setNewMemberEmail(e.target.value)}
									/>
								</div>
								<div className="space-y-2">
									<Label htmlFor="role">Role</Label>
									<Select
										value={newMemberRole}
										onValueChange={(value) => setNewMemberRole(value as Role)}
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
									onClick={() => setIsAddMemberOpen(false)}
								>
									Cancel
								</Button>
								<Button
									onClick={handleAddMember}
									disabled={addMemberMutation.isPending}
								>
									{addMemberMutation.isPending ? "Adding..." : "Add Member"}
								</Button>
							</DialogFooter>
						</DialogContent>
					</Dialog>
				</div>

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
														<AvatarImage src={member.user.image || undefined} />
														<AvatarFallback>
															{getInitials(member.user.name, member.user.email)}
														</AvatarFallback>
													</Avatar>
													<div>
														<div className="font-medium">
															{member.user.name || member.user.email}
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
												<Badge
													variant="secondary"
													className={roleColors[member.role]}
												>
													{roleLabels[member.role]}
												</Badge>
											</TableCell>
											<TableCell className="text-muted-foreground">
												{new Date(member.createdAt).toLocaleDateString()}
											</TableCell>
											<TableCell>
												<DropdownMenu>
													<DropdownMenuTrigger asChild>
														<Button
															variant="ghost"
															size="icon"
															disabled={
																!canManageMembers || !canModifyMember(member)
															}
														>
															<MoreHorizontal className="h-4 w-4" />
														</Button>
													</DropdownMenuTrigger>
													<DropdownMenuContent align="end">
														<DropdownMenuItem
															onClick={() => handleOpenChangeRole(member)}
														>
															<UserCog className="mr-2 h-4 w-4" />
															Change Role
														</DropdownMenuItem>
														<DropdownMenuItem
															className="text-destructive"
															onClick={() => {
																if (
																	confirm(
																		`Are you sure you want to remove ${member.user.name || member.user.email}?`,
																	)
																) {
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
							{selectedMember?.user.name || selectedMember?.user.email}
						</DialogDescription>
					</DialogHeader>
					<div className="space-y-4 py-4">
						<div className="space-y-2">
							<Label htmlFor="change-role">Role</Label>
							<Select
								value={newRole}
								onValueChange={(value) => setNewRole(value as Role)}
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
							onClick={() => setIsChangeRoleOpen(false)}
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
