"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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

type Role = "owner" | "admin" | "developer" | "viewer";

interface Member {
	id: string;
	userId: string;
	organizationId: string;
	role: Role;
	createdAt: string;
	updatedAt: string;
	user: {
		id: string;
		name: string | null;
		email: string;
		image: string | null;
	};
}

interface MembersResponse {
	members: Member[];
}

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
	const queryClient = useQueryClient();
	const [isAddMemberOpen, setIsAddMemberOpen] = useState(false);
	const [newMemberEmail, setNewMemberEmail] = useState("");
	const [newMemberRole, setNewMemberRole] = useState<Role>("developer");

	const { data, isLoading } = useQuery<MembersResponse>({
		queryKey: ["organization-members", selectedOrganization?.id],
		queryFn: async () => {
			const response = await fetch(
				`/api/organization/${selectedOrganization?.id}/members`,
			);
			if (!response.ok) {
				throw new Error("Failed to fetch members");
			}
			return await response.json();
		},
		enabled: !!selectedOrganization?.id,
	});

	const currentUserRole = selectedOrganization?.userRole;

	const canManageMembers =
		currentUserRole === "owner" || currentUserRole === "admin";

	const addMemberMutation = useMutation({
		mutationFn: async ({ email, role }: { email: string; role: Role }) => {
			const response = await fetch(
				`/api/organization/${selectedOrganization?.id}/members`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ email, role }),
				},
			);

			if (!response.ok) {
				const error = await response.json();
				throw new Error(error.message || "Failed to add member");
			}

			return await response.json();
		},
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: ["organization-members", selectedOrganization?.id],
			});
			setIsAddMemberOpen(false);
			setNewMemberEmail("");
			setNewMemberRole("developer");
			toast({
				title: "Success",
				description: "Member added successfully",
			});
		},
		onError: (error: Error) => {
			toast({
				title: "Error",
				description: error.message,
				variant: "destructive",
			});
		},
	});

	const updateMemberMutation = useMutation({
		mutationFn: async ({
			memberId,
			role,
		}: {
			memberId: string;
			role: Role;
		}) => {
			const response = await fetch(
				`/api/organization/${selectedOrganization?.id}/members/${memberId}`,
				{
					method: "PATCH",
					headers: {
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ role }),
				},
			);

			if (!response.ok) {
				const error = await response.json();
				throw new Error(error.message || "Failed to update member");
			}

			return await response.json();
		},
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: ["organization-members", selectedOrganization?.id],
			});
			toast({
				title: "Success",
				description: "Member role updated successfully",
			});
		},
		onError: (error: Error) => {
			toast({
				title: "Error",
				description: error.message,
				variant: "destructive",
			});
		},
	});

	const removeMemberMutation = useMutation({
		mutationFn: async (memberId: string) => {
			const response = await fetch(
				`/api/organization/${selectedOrganization?.id}/members/${memberId}`,
				{
					method: "DELETE",
				},
			);

			if (!response.ok) {
				const error = await response.json();
				throw new Error(error.message || "Failed to remove member");
			}

			return await response.json();
		},
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: ["organization-members", selectedOrganization?.id],
			});
			toast({
				title: "Success",
				description: "Member removed successfully",
			});
		},
		onError: (error: Error) => {
			toast({
				title: "Error",
				description: error.message,
				variant: "destructive",
			});
		},
	});

	const handleAddMember = () => {
		if (!newMemberEmail) {
			toast({
				title: "Error",
				description: "Please enter an email address",
				variant: "destructive",
			});
			return;
		}
		addMemberMutation.mutate({ email: newMemberEmail, role: newMemberRole });
	};

	const canModifyMember = (member: Member) => {
		if (currentUserRole === "owner") {
			return true;
		}
		if (currentUserRole === "admin" && member.role !== "owner") {
			return true;
		}
		return false;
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
					{canManageMembers && (
						<Dialog open={isAddMemberOpen} onOpenChange={setIsAddMemberOpen}>
							<DialogTrigger asChild>
								<Button>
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
					)}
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
										{canManageMembers && <TableHead className="w-[50px]" />}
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
											{canManageMembers && (
												<TableCell>
													{canModifyMember(member) && (
														<DropdownMenu>
															<DropdownMenuTrigger asChild>
																<Button variant="ghost" size="icon">
																	<MoreHorizontal className="h-4 w-4" />
																</Button>
															</DropdownMenuTrigger>
															<DropdownMenuContent align="end">
																<DropdownMenuItem
																	onClick={() => {
																		const newRole = prompt(
																			"Select role: owner, admin, developer, viewer",
																			member.role,
																		);
																		if (
																			newRole &&
																			[
																				"owner",
																				"admin",
																				"developer",
																				"viewer",
																			].includes(newRole)
																		) {
																			updateMemberMutation.mutate({
																				memberId: member.id,
																				role: newRole as Role,
																			});
																		}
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
																				`Are you sure you want to remove ${member.user.name || member.user.email}?`,
																			)
																		) {
																			removeMemberMutation.mutate(member.id);
																		}
																	}}
																>
																	<Trash2 className="mr-2 h-4 w-4" />
																	Remove
																</DropdownMenuItem>
															</DropdownMenuContent>
														</DropdownMenu>
													)}
												</TableCell>
											)}
										</TableRow>
									))}
								</TableBody>
							</Table>
						)}
					</CardContent>
				</Card>
			</div>
		</div>
	);
}
