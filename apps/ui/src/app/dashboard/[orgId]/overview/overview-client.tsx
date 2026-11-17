"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	AlertCircle,
	Check,
	CheckCircle2,
	ChevronLeft,
	ChevronRight,
	Clock,
	FolderOpen,
	Globe,
	Loader2,
	Mail,
	Plus,
	Search,
	Server,
	Triangle,
	X,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { toast } from "sonner";

import { NewProjectDialog } from "@/components/dashboard/new-project-dialog";
import { AgentSetupPill } from "@/components/shared/agent-setup-pill";
import { AGENT_SETUP_DISMISSED_COOKIE } from "@/lib/agent-setup";
import { useAppConfig } from "@/lib/config";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";
import { isDeploymentInProgress } from "@/lib/status-utils";

import {
	Button,
	GlassContainer,
	Input,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Tag,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";
import type { Project } from "@/lib/types";

export type ProjectsResponse =
	paths["/orgs/{id}/projects"]["get"]["responses"][200]["content"]["application/json"];
export type DomainsResponse =
	paths["/orgs/{orgId}/domains"]["get"]["responses"][200]["content"]["application/json"];

interface OrganizationDomain {
	id: string;
	domain: string;
	verificationStatus: "pending" | "verified" | "failed";
	dnsManagementMode: "ploy_managed" | "third_party";
	nsVerified: boolean;
}

interface OrganizationOverviewProps {
	orgId: string;
	initialProjectsData: ProjectsResponse | null;
	initialDomainsData: DomainsResponse | null;
	showAgentSetup: boolean;
}

const PAGE_SIZE_OPTIONS = [25, 50, 100];

const SORT_OPTIONS = [
	{ value: "updatedAt:desc", label: "Last updated" },
	{ value: "updatedAt:asc", label: "Least recently updated" },
	{ value: "createdAt:desc", label: "Newest" },
	{ value: "createdAt:asc", label: "Oldest" },
	{ value: "name:asc", label: "Name (A–Z)" },
	{ value: "name:desc", label: "Name (Z–A)" },
] as const;

const DEFAULT_SORT = "updatedAt:desc";

export function OrganizationOverview({
	orgId,
	initialProjectsData,
	initialDomainsData,
	showAgentSetup: initialShowAgentSetup,
}: OrganizationOverviewProps) {
	const { selectedOrganization } = useDashboardContext();
	const [showAgentSetup, setShowAgentSetup] = useState(initialShowAgentSetup);
	const dismissAgentSetup = () => {
		document.cookie = `${AGENT_SETUP_DISMISSED_COOKIE}=1; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`;
		setShowAgentSetup(false);
	};
	const api = useApi();
	const config = useAppConfig();
	const router = useRouter();
	const queryClient = useQueryClient();
	const [isNewProjectDialogOpen, setIsNewProjectDialogOpen] = useState(false);

	const [searchInput, setSearchInput] = useState("");
	const [search, setSearch] = useState("");
	const [sortValue, setSortValue] = useState<string>(DEFAULT_SORT);
	const [pageSize, setPageSize] = useState(PAGE_SIZE_OPTIONS[0]);
	const [page, setPage] = useState(1);
	const searchTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);

	const [sort, order] = sortValue.split(":") as [
		"createdAt" | "updatedAt" | "name",
		"asc" | "desc",
	];
	const offset = (page - 1) * pageSize;

	// The server prefetches projects/domains for the default view only. Seed the
	// query with that data so the first render shows real content instead of an
	// empty state; filtered/paginated queries fetch fresh on the client.
	const isDefaultProjectsQuery =
		!search &&
		sortValue === DEFAULT_SORT &&
		page === 1 &&
		pageSize === PAGE_SIZE_OPTIONS[0];
	const isDefaultDomainsQuery = !search;

	const handleSearchChange = (value: string) => {
		setSearchInput(value);
		if (searchTimeout.current) {
			clearTimeout(searchTimeout.current);
		}
		searchTimeout.current = setTimeout(() => {
			setSearch(value);
			setPage(1);
		}, 300);
	};

	const handleSortChange = (value: string) => {
		setSortValue(value);
		setPage(1);
	};

	const handlePageSizeChange = (value: string) => {
		setPageSize(Number(value));
		setPage(1);
	};

	const { data: projectsData } = api.useQuery(
		"get",
		"/orgs/{id}/projects",
		{
			params: {
				path: {
					id: orgId,
				},
				query: {
					search: search || undefined,
					sort,
					order,
					limit: String(pageSize),
					offset: String(offset),
				},
			},
		},
		{
			enabled: !!orgId,
			initialData: isDefaultProjectsQuery
				? (initialProjectsData ?? undefined)
				: undefined,
			refetchInterval: (query) =>
				query.state.data?.projects.some(
					(project) =>
						project.latestDeployment &&
						isDeploymentInProgress(project.latestDeployment.status),
				)
					? 5000
					: false,
		},
	);

	const { data: domainsData } = api.useQuery(
		"get",
		"/orgs/{orgId}/domains",
		{
			params: { path: { orgId }, query: { search: search || undefined } },
		},
		{
			enabled: !!orgId,
			initialData: isDefaultDomainsQuery
				? (initialDomainsData ?? undefined)
				: undefined,
		},
	);

	const { data: invitationsData } = api.useQuery("get", "/user/invitations");

	const invalidateInvitationQueries = () => {
		const invitationsQueryKey = api.queryOptions(
			"get",
			"/user/invitations",
		).queryKey;
		void queryClient.invalidateQueries({ queryKey: invitationsQueryKey });
	};

	const acceptInvitationMutation = api.useMutation(
		"post",
		"/user/invitations/{invitationId}/accept",
		{
			onSuccess: () => {
				invalidateInvitationQueries();
				const orgsQueryKey = api.queryOptions("get", "/orgs").queryKey;
				void queryClient.invalidateQueries({ queryKey: orgsQueryKey });
				router.refresh();
				toast.success("Invitation accepted");
			},
			onError: () => {
				toast.error("Failed to accept invitation");
			},
		},
	);

	const declineInvitationMutation = api.useMutation(
		"post",
		"/user/invitations/{invitationId}/decline",
		{
			onSuccess: () => {
				invalidateInvitationQueries();
				toast.success("Invitation declined");
			},
			onError: () => {
				toast.error("Failed to decline invitation");
			},
		},
	);

	const projects = projectsData?.projects ?? [];
	const total = projectsData?.total ?? 0;
	const totalPages = Math.max(1, Math.ceil(total / pageSize));
	const domains = (domainsData?.domains ?? []) as OrganizationDomain[];
	const pendingInvitations = invitationsData?.invitations ?? [];
	const isInvitationActionPending =
		acceptInvitationMutation.isPending || declineInvitationMutation.isPending;

	const getDomainStatusTag = (domain: OrganizationDomain) => {
		if (domain.dnsManagementMode === "ploy_managed") {
			if (domain.nsVerified) {
				return (
					<Tag icon={<CheckCircle2 />} variant="success">
						Active
					</Tag>
				);
			}
			return (
				<Tag icon={<Clock />} variant="warning">
					Awaiting NS
				</Tag>
			);
		}
		if (domain.verificationStatus === "verified") {
			return (
				<Tag icon={<CheckCircle2 />} variant="success">
					Active
				</Tag>
			);
		}
		if (domain.verificationStatus === "failed") {
			return (
				<Tag icon={<AlertCircle />} variant="error">
					Failed
				</Tag>
			);
		}
		return (
			<Tag icon={<Clock />} variant="default">
				Pending
			</Tag>
		);
	};

	const getProjectStatusTag = (status: string) => {
		switch (status) {
			case "success":
				return (
					<Tag icon={<Check />} variant="success">
						Success
					</Tag>
				);
			case "failure":
				return (
					<Tag icon={<X />} variant="error">
						Failed
					</Tag>
				);
			case "timeout":
				return (
					<Tag icon={<AlertCircle />} variant="error">
						Timeout
					</Tag>
				);
			case "canceled":
				return (
					<Tag icon={<X />} variant="default">
						Canceled
					</Tag>
				);
			case "pending":
			case "syncing":
			case "building":
			case "uploading":
				return (
					<Tag icon={<Loader2 className="animate-spin" />} variant="blue">
						{status.charAt(0).toUpperCase() + status.slice(1)}
					</Tag>
				);
			default:
				return null;
		}
	};

	const handleProjectCreated = (project: Project) => {
		router.push(`/dashboard/${orgId}/${project.id}`);
	};

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-8 pt-6">
				{/* Header */}
				<div className="flex flex-col md:flex-row md:items-start md:justify-between gap-6">
					<div>
						<h1 className="text-3xl font-bold tracking-tight mb-2">
							{selectedOrganization?.name ?? "Organization"} Overview
						</h1>
						<p className="text-muted-foreground">
							View and manage domains and projects in this organization
						</p>
					</div>
					{showAgentSetup && (
						<AgentSetupPill
							location="dashboard"
							onDismiss={dismissAgentSetup}
						/>
					)}
				</div>

				{/* Pending Invites */}
				{pendingInvitations.length > 0 && (
					<section>
						<h2 className="text-xl font-semibold mb-4">Invites</h2>
						<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
							{pendingInvitations.map((invitation) => (
								<GlassContainer
									key={invitation.id}
									rounded="2xl"
									shadow="md"
									className="p-5 h-full"
								>
									<div className="flex items-start gap-4">
										<div className="w-10 h-10 rounded-xl bg-gray-100 dark:bg-white/[0.06] flex items-center justify-center flex-shrink-0">
											<Mail className="w-5 h-5 text-muted-foreground" />
										</div>
										<div className="flex-1 min-w-0">
											<h3 className="text-base font-semibold mb-1 truncate">
												{invitation.organization.name}
											</h3>
											<p className="text-xs text-muted-foreground mb-4">
												{invitation.invitedBy.name ||
													invitation.invitedBy.email}{" "}
												invited you to join as{" "}
												<span className="capitalize">{invitation.role}</span>
											</p>
											<div className="flex gap-2">
												<Button
													variant="primary"
													size="sm"
													disabled={isInvitationActionPending}
													onClick={() => {
														acceptInvitationMutation.mutate({
															params: {
																path: { invitationId: invitation.id },
															},
														});
													}}
												>
													<Check className="w-4 h-4" />
													Accept
												</Button>
												<Button
													variant="outline"
													size="sm"
													disabled={isInvitationActionPending}
													onClick={() => {
														declineInvitationMutation.mutate({
															params: {
																path: { invitationId: invitation.id },
															},
														});
													}}
												>
													<X className="w-4 h-4" />
													Decline
												</Button>
											</div>
										</div>
									</div>
								</GlassContainer>
							))}
						</div>
					</section>
				)}

				{/* Search */}
				<Input
					leftIcon={Search}
					placeholder="Search projects and domains..."
					value={searchInput}
					onChange={(e) => handleSearchChange(e.target.value)}
					className="max-w-md"
				/>

				{/* Domains Section */}
				<section>
					<div className="flex items-center justify-between mb-4">
						<h2 className="text-xl font-semibold">Domains</h2>
						<Link
							prefetch={true}
							href={`/dashboard/${orgId}/domains`}
							className="text-sm text-muted-foreground hover:text-foreground transition-colors"
						>
							Manage domains
						</Link>
					</div>

					{domains.length === 0 ? (
						search ? (
							<p className="text-sm text-muted-foreground">
								No domains match your search.
							</p>
						) : (
							<Link
								prefetch={true}
								href={`/dashboard/${orgId}/domains`}
								className="block"
							>
								<GlassContainer
									rounded="2xl"
									shadow="md"
									className="p-5 flex items-center gap-4 group cursor-pointer hover:border-gray-300 dark:hover:border-white/[0.15] transition-all duration-200 border-dashed"
								>
									<div className="w-10 h-10 rounded-lg bg-gray-100 dark:bg-white/[0.06] flex items-center justify-center flex-shrink-0 group-hover:scale-105 transition-transform duration-200">
										<Plus className="w-5 h-5 text-muted-foreground" />
									</div>
									<div>
										<h3 className="text-base font-semibold mb-0.5">
											Add your first domain
										</h3>
										<p className="text-sm text-muted-foreground">
											Set up DNS management for your apex domains
										</p>
									</div>
								</GlassContainer>
							</Link>
						)
					) : (
						<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
							{domains.map((domain) => (
								<Link
									prefetch={true}
									key={domain.id}
									href={`/dashboard/${orgId}/domains`}
									className="block"
								>
									<GlassContainer
										rounded="2xl"
										shadow="md"
										className="p-5 h-full group cursor-pointer hover:border-gray-300 dark:hover:border-white/[0.15] transition-all duration-200"
									>
										<div className="flex items-start gap-4">
											<div className="w-10 h-10 rounded-xl bg-gray-100 dark:bg-white/[0.06] flex items-center justify-center flex-shrink-0">
												<Globe className="w-5 h-5 text-muted-foreground" />
											</div>
											<div className="flex-1 min-w-0">
												<h3 className="text-base font-semibold mb-1 truncate">
													{domain.domain}
												</h3>
												<p className="text-xs text-muted-foreground flex items-center gap-1 mb-3">
													{domain.dnsManagementMode === "ploy_managed" ? (
														<>
															<Server className="h-3 w-3" />
															Ploy-managed
														</>
													) : (
														<>
															<Globe className="h-3 w-3" />
															Third-party
														</>
													)}
												</p>
												{getDomainStatusTag(domain)}
											</div>
										</div>
									</GlassContainer>
								</Link>
							))}
						</div>
					)}
				</section>

				{/* Projects Section */}
				<section>
					<div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-6">
						<h2 className="text-xl font-semibold">Projects</h2>
						<div className="flex items-center gap-2">
							<Select value={sortValue} onValueChange={handleSortChange}>
								<SelectTrigger className="w-[200px]">
									<SelectValue placeholder="Sort by" />
								</SelectTrigger>
								<SelectContent>
									{SORT_OPTIONS.map((option) => (
										<SelectItem key={option.value} value={option.value}>
											{option.label}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							<Select
								value={String(pageSize)}
								onValueChange={handlePageSizeChange}
							>
								<SelectTrigger className="w-[140px]">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{PAGE_SIZE_OPTIONS.map((size) => (
										<SelectItem key={size} value={String(size)}>
											{size} per page
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							<Button
								variant="outline"
								render={
									<Link prefetch={true} href={`/dashboard/${orgId}/migrate`} />
								}
							>
								<Triangle className="w-4 h-4 fill-current" />
								Import from Vercel
							</Button>
							<Button
								variant="primary"
								onClick={() => {
									setIsNewProjectDialogOpen(true);
								}}
							>
								<Plus className="w-4 h-4" />
								New Project
							</Button>
						</div>
					</div>

					{projects.length === 0 ? (
						<GlassContainer
							rounded="2xl"
							shadow="md"
							className="p-8 flex flex-col items-center justify-center text-center gap-2"
						>
							<FolderOpen className="w-8 h-8 text-muted-foreground" />
							<h3 className="text-base font-semibold">
								{search ? "No projects match your search" : "No projects yet"}
							</h3>
							<p className="text-sm text-muted-foreground">
								{search
									? "Try a different search term."
									: "Create your first project to get started."}
							</p>
						</GlassContainer>
					) : (
						<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
							{projects.map((project) => (
								<Link
									prefetch={true}
									key={project.id}
									href={`/dashboard/${orgId}/${project.id}`}
									className="block"
								>
									<GlassContainer
										rounded="2xl"
										shadow="lg"
										className="p-5 flex flex-col h-full min-h-[180px] group cursor-pointer hover:border-gray-300 dark:hover:border-white/[0.15] transition-all duration-200"
									>
										<div className="flex items-start justify-between mb-6">
											<div className="flex items-start gap-4">
												<div className="w-10 h-10 rounded-xl bg-gray-100 dark:bg-white/[0.06] flex items-center justify-center flex-shrink-0">
													<FolderOpen className="w-5 h-5 text-muted-foreground" />
												</div>
												<div>
													<h3 className="text-base font-semibold mb-1">
														{project.name}
													</h3>
													<span className="text-xs text-muted-foreground capitalize">
														{project.kind ?? "Project"}
													</span>
												</div>
											</div>
										</div>

										<div className="mt-auto space-y-3">
											{project.latestDeployment &&
												getProjectStatusTag(project.latestDeployment.status)}
											{project.latestDeploymentId &&
												(project.defaultBranchCustomDomain ||
													project.deploymentUrl) && (
													<div
														className="text-sm text-muted-foreground truncate hover:text-foreground transition-colors"
														onClick={(e) => {
															e.stopPropagation();
														}}
													>
														{project.defaultBranchCustomDomain ||
															`${project.deploymentUrl}.${config.customDomain}`}
													</div>
												)}
										</div>
									</GlassContainer>
								</Link>
							))}
						</div>
					)}

					{/* Pagination */}
					{total > pageSize && (
						<div className="flex items-center justify-between mt-6">
							<p className="text-sm text-muted-foreground">
								Page {page} of {totalPages}
							</p>
							<div className="flex gap-2">
								<Button
									variant="outline"
									size="sm"
									onClick={() => setPage((p) => Math.max(1, p - 1))}
									disabled={page <= 1}
								>
									<ChevronLeft className="h-4 w-4" />
									Previous
								</Button>
								<Button
									variant="outline"
									size="sm"
									onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
									disabled={page >= totalPages}
								>
									Next
									<ChevronRight className="h-4 w-4" />
								</Button>
							</div>
						</div>
					)}
				</section>
			</div>

			<NewProjectDialog
				isOpen={isNewProjectDialogOpen}
				setIsOpen={setIsNewProjectDialogOpen}
				selectedOrganization={selectedOrganization}
				onProjectCreated={handleProjectCreated}
			/>
		</div>
	);
}
