"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	AlertTriangle,
	Archive,
	BarChart3,
	Boxes,
	ChevronDown,
	ChevronUp,
	Clock,
	Zap,
	ComputerIcon,
	CreditCard,
	Database,
	ExternalLink,
	FolderKanban,
	FolderOpen,
	GitBranchPlus,
	GitCommit,
	Globe,
	Layers,
	KeyRound,
	LayoutDashboard,
	ListChecks,
	Mail,
	MoonIcon,
	ScrollText,
	Settings,
	Shield,
	SunIcon,
	User as UserIcon,
	Users,
} from "lucide-react";
import Link from "next/link";
import {
	useParams,
	usePathname,
	useRouter,
	useSearchParams,
	type ReadonlyURLSearchParams,
} from "next/navigation";
import { useTheme } from "next-themes";
import { useMemo, useState, useEffect } from "react";

import {
	Sidebar,
	SidebarContent,
	SidebarFooter,
	SidebarGroup,
	SidebarGroupContent,
	SidebarGroupLabel,
	SidebarHeader,
	SidebarMenu,
	SidebarMenuButton,
	SidebarMenuItem,
	SidebarMenuSub,
	SidebarMenuSubButton,
	SidebarMenuSubItem,
	useSidebar,
} from "@/components/ui/sidebar";
import { useDashboardNavigation } from "@/hooks/useDashboardNavigation";
import { useUser } from "@/hooks/useUser";
import { clearLastUsedProjectCookiesAction } from "@/lib/actions/last-used-project";
import { useAnalytics } from "@/lib/analytics";
import { useAuth } from "@/lib/auth-client";
import { useDashboardContext } from "@/lib/dashboard-context";
import Logo from "@/lib/icons/Logo";
import { buildUrlWithParams } from "@/lib/navigation-utils";

import {
	cn,
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@meetploy/storybook";

import { OrganizationSwitcher } from "./organization-switcher";

import type { Organization, User } from "@/lib/types";
import type { LucideIcon } from "lucide-react";

// Configuration
interface NavItem {
	href: string;
	label: string;
	icon: LucideIcon;
}

const PROJECT_NAVIGATION: readonly NavItem[] = [
	{
		href: "",
		label: "Dashboard",
		icon: LayoutDashboard,
	},
	{
		href: "deployments",
		label: "Deployments",
		icon: GitCommit,
	},
	{
		href: "logs",
		label: "Logs",
		icon: ScrollText,
	},
	{
		href: "analytics",
		label: "Request analytics",
		icon: BarChart3,
	},
	{
		href: "product-analytics",
		label: "Product analytics",
		icon: BarChart3,
	},
	{
		href: "errors",
		label: "Errors",
		icon: AlertTriangle,
	},
] as const;

const PROJECT_RESOURCES: readonly NavItem[] = [
	{ href: "email", label: "Email", icon: Mail },
	{
		href: "database",
		label: "Database",
		icon: Database,
	},
	{
		href: "queues",
		label: "Queues",
		icon: ListChecks,
	},
	{
		href: "state",
		label: "State",
		icon: Archive,
	},
	{
		href: "cache",
		label: "Cache",
		icon: Zap,
	},
	{
		href: "file-storage",
		label: "File Storage",
		icon: FolderOpen,
	},
	{
		href: "workflows",
		label: "Workflows",
		icon: GitBranchPlus,
	},
	{
		href: "crons",
		label: "Crons",
		icon: Clock,
	},
	{
		href: "sandboxes",
		label: "Sandboxes",
		icon: Boxes,
	},
] as const;

const PROJECT_SETTINGS = [
	{
		href: "settings/preferences",
		label: "Preferences",
	},
	{
		href: "settings/source",
		label: "Source",
	},
	{
		href: "settings/domains",
		label: "Custom Domains",
	},
	{
		href: "settings/variables",
		label: "Variables",
	},
] as const;

const ORGANIZATION_NAVIGATION: readonly NavItem[] = [
	{
		href: "overview",
		label: "Overview",
		icon: FolderKanban,
	},
	{
		href: "deployments",
		label: "Deployments",
		icon: GitCommit,
	},
	{
		href: "logs",
		label: "Logs",
		icon: ScrollText,
	},
	{
		href: "analytics",
		label: "Request analytics",
		icon: BarChart3,
	},
	{
		href: "product-analytics",
		label: "Product analytics",
		icon: BarChart3,
	},
	{
		href: "team",
		label: "Team",
		icon: Users,
	},
	{
		href: "domains",
		label: "Domains",
		icon: Globe,
	},
] as const;

const ORGANIZATION_RESOURCES: readonly NavItem[] = [
	{ href: "email", label: "Email", icon: Mail },
	{
		href: "databases",
		label: "Databases",
		icon: Database,
	},
	{
		href: "auth",
		label: "Auth",
		icon: KeyRound,
	},
	{
		href: "queues",
		label: "Queues",
		icon: ListChecks,
	},
	{
		href: "state",
		label: "State",
		icon: Archive,
	},
	{
		href: "cache",
		label: "Cache",
		icon: Zap,
	},
	{
		href: "file-storage",
		label: "File Storage",
		icon: FolderOpen,
	},
	{
		href: "workflows",
		label: "Workflows",
		icon: GitBranchPlus,
	},
	{
		href: "crons",
		label: "Crons",
		icon: Clock,
	},
] as const;

const ORGANIZATION_SETTINGS = [
	{
		href: "settings/preferences",
		label: "Preferences",
	},
	{
		href: "settings/billing",
		label: "Billing",
		search: { success: undefined, canceled: undefined },
	},
] as const;

// TOOLS_RESOURCES will be created dynamically inside the component

const USER_MENU_ITEMS = [
	{
		href: "settings/account",
		label: "Account",
		icon: UserIcon,
	},
	{
		href: "settings/billing",
		label: "Billing",
		icon: CreditCard,
		search: { success: undefined, canceled: undefined },
	},
	{
		href: "settings/security",
		label: "Security",
		icon: Shield,
	},
] as const;

interface DashboardSidebarProps {
	organizations: Organization[];
	onSelectOrganization: (org: Organization | null) => void;
	onOrganizationCreated: (org: Organization) => void;
	selectedOrganization: Organization | null;
}

// Sub-components
function DashboardSidebarHeader({
	organizations,
	selectedOrganization,
	onSelectOrganization,
	onOrganizationCreated,
}: {
	organizations: Organization[];
	selectedOrganization: Organization | null;
	onSelectOrganization: (org: Organization | null) => void;
	onOrganizationCreated: (org: Organization) => void;
}) {
	const { buildUrl } = useDashboardNavigation();

	return (
		<SidebarHeader>
			<div className="flex h-14 items-center px-4">
				<Link
					href={buildUrl()}
					className="inline-flex items-center space-x-2"
					prefetch={true}
				>
					<Logo className="h-8 w-8 rounded-full text-black dark:text-white" />
					<span className="text-xl font-bold tracking-tight">Ploy</span>
				</Link>
			</div>
			<OrganizationSwitcher
				organizations={organizations}
				selectedOrganization={selectedOrganization}
				onSelectOrganization={onSelectOrganization}
				onOrganizationCreated={onOrganizationCreated}
			/>
		</SidebarHeader>
	);
}

function NavigationItem({
	item,
	isActive,
	onClick,
}: {
	item: NavItem;
	isActive: (path: string) => boolean;
	onClick: () => void;
}) {
	const { buildUrl } = useDashboardNavigation();
	const href = buildUrl(item.href);
	const active = isActive(item.href);

	return (
		<SidebarMenuItem>
			<Link
				href={href}
				className={cn(
					"flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-sm font-medium transition-all duration-200",
					active
						? "border-border bg-card text-foreground shadow-sm"
						: "border-transparent text-muted-foreground hover:bg-accent hover:text-accent-foreground",
				)}
				onClick={onClick}
				prefetch={true}
			>
				<item.icon className="h-4 w-4" />
				<span>{item.label}</span>
			</Link>
		</SidebarMenuItem>
	);
}

function ResourcesSection({
	items,
	getHref,
	isActive,
	onNavClick,
}: {
	items: readonly NavItem[];
	getHref: (href: string) => string;
	isActive: (path: string) => boolean;
	onNavClick: () => void;
}) {
	const hasActiveChild = items.some((item) => isActive(item.href));
	const [open, setOpen] = useState(hasActiveChild);

	useEffect(() => {
		if (hasActiveChild) {
			setOpen(true);
		}
	}, [hasActiveChild]);

	return (
		<Collapsible
			open={open}
			onOpenChange={setOpen}
			render={<SidebarMenuItem />}
		>
			<CollapsibleTrigger
				render={
					<button
						type="button"
						className={cn(
							"flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-sm font-medium transition-all duration-200 cursor-pointer",
							hasActiveChild && !open
								? "border-border bg-card text-foreground shadow-sm"
								: "border-transparent text-muted-foreground hover:bg-accent hover:text-accent-foreground",
						)}
					/>
				}
			>
				<Layers className="h-4 w-4" />
				<span>Resources</span>
				<ChevronDown
					className={cn(
						"ml-auto h-4 w-4 transition-transform duration-200",
						open && "rotate-180",
					)}
				/>
			</CollapsibleTrigger>
			<CollapsibleContent>
				<SidebarMenuSub className="ml-4 border-l border-border pl-2 mt-1">
					{items.map((item) => {
						const active = isActive(item.href);
						return (
							<SidebarMenuSubItem key={item.href}>
								<Link
									href={getHref(item.href)}
									className={cn(
										"flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-sm font-medium transition-all duration-200",
										active
											? "border-border bg-card text-foreground shadow-sm"
											: "border-transparent text-muted-foreground hover:bg-accent hover:text-accent-foreground",
									)}
									onClick={onNavClick}
									prefetch={true}
								>
									<item.icon className="h-4 w-4" />
									<span>{item.label}</span>
								</Link>
							</SidebarMenuSubItem>
						);
					})}
				</SidebarMenuSub>
			</CollapsibleContent>
		</Collapsible>
	);
}

function ProjectResourcesSection({
	isActive,
	onNavClick,
}: {
	isActive: (path: string) => boolean;
	onNavClick: () => void;
}) {
	const { buildUrl } = useDashboardNavigation();
	const { selectedProject } = useDashboardContext();

	return (
		<ResourcesSection
			items={PROJECT_RESOURCES.filter(
				(item) => item.href !== "email" || selectedProject?.kind === "dynamic",
			)}
			getHref={buildUrl}
			isActive={isActive}
			onNavClick={onNavClick}
		/>
	);
}

function ProjectSettingsSection({
	isActive,
	isMobile,
	toggleSidebar,
}: {
	isActive: (path: string) => boolean;
	isMobile: boolean;
	toggleSidebar: () => void;
}) {
	const { buildUrl } = useDashboardNavigation();
	const settingsActive =
		isActive("settings/preferences") ||
		isActive("settings/source") ||
		isActive("settings/domains") ||
		isActive("settings/variables");

	return (
		<SidebarMenuItem>
			<div
				className={cn(
					"flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-all duration-200 cursor-pointer",
					settingsActive
						? "text-foreground"
						: "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
				)}
			>
				<Settings className="h-4 w-4" />
				<span>Settings</span>
			</div>
			<SidebarMenuSub className="ml-4 border-l border-border pl-2 mt-1">
				{PROJECT_SETTINGS.map((item) => (
					<SidebarMenuSubItem key={item.href}>
						<SidebarMenuSubButton
							isActive={isActive(item.href)}
							render={
								<Link
									href={buildUrl(item.href)}
									onClick={() => {
										if (isMobile) {
											toggleSidebar();
										}
									}}
									prefetch={true}
								/>
							}
						>
							<span>{item.label}</span>
						</SidebarMenuSubButton>
					</SidebarMenuSubItem>
				))}
			</SidebarMenuSub>
		</SidebarMenuItem>
	);
}

function OrganizationSection({
	isActive,
	isMobile,
	toggleSidebar,
	searchParams,
}: {
	isActive: (path: string) => boolean;
	isMobile: boolean;
	toggleSidebar: () => void;
	searchParams: ReadonlyURLSearchParams;
}) {
	const { orgId } = useDashboardNavigation();

	return (
		<SidebarGroup>
			<SidebarGroupLabel className="text-muted-foreground px-2 text-xs font-medium uppercase tracking-wider">
				Organization
			</SidebarGroupLabel>
			<SidebarGroupContent className="mt-2">
				<SidebarMenu>
					{ORGANIZATION_NAVIGATION.map((item) => {
						const active = isActive(item.href);
						return (
							<SidebarMenuItem key={item.href}>
								<Link
									href={`/dashboard/${orgId}/${item.href}`}
									className={cn(
										"flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-sm font-medium transition-all duration-200",
										active
											? "border-border bg-card text-foreground shadow-sm"
											: "border-transparent text-muted-foreground hover:bg-accent hover:text-accent-foreground",
									)}
									onClick={() => {
										if (isMobile) {
											toggleSidebar();
										}
									}}
									prefetch={true}
								>
									<item.icon className="h-4 w-4" />
									<span>{item.label}</span>
								</Link>
							</SidebarMenuItem>
						);
					})}
					<ResourcesSection
						items={ORGANIZATION_RESOURCES}
						getHref={(href) => `/dashboard/${orgId}/${href}`}
						isActive={isActive}
						onNavClick={() => {
							if (isMobile) {
								toggleSidebar();
							}
						}}
					/>
					<SidebarMenuItem>
						<div
							className={cn(
								"flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-all duration-200 cursor-pointer",
								isActive("settings/preferences") ||
									isActive("settings/billing") ||
									isActive("settings/transactions") ||
									isActive("settings/policies")
									? "text-foreground"
									: "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
							)}
						>
							<Settings className="h-4 w-4" />
							<span>Settings</span>
						</div>
						<SidebarMenuSub className="ml-4 border-l border-border pl-2 mt-1">
							{ORGANIZATION_SETTINGS.map((item) => (
								<SidebarMenuSubItem key={item.href}>
									<SidebarMenuSubButton
										isActive={isActive(item.href)}
										render={
											<Link
												href={
													"search" in item
														? buildUrlWithParams(
																`/dashboard/${orgId}/${item.href}`,
																searchParams,
																item.search,
															)
														: `/dashboard/${orgId}/${item.href}`
												}
												onClick={() => {
													if (isMobile) {
														toggleSidebar();
													}
												}}
												prefetch={true}
											/>
										}
									>
										<span>{item.label}</span>
									</SidebarMenuSubButton>
								</SidebarMenuSubItem>
							))}
						</SidebarMenuSub>
					</SidebarMenuItem>
				</SidebarMenu>
			</SidebarGroupContent>
		</SidebarGroup>
	);
}

function ToolsResourcesSection({
	toolsResources,
	isMobile,
	toggleSidebar,
}: {
	toolsResources: readonly {
		href: string;
		label: string;
		icon: LucideIcon;
		internal: boolean;
	}[];
	isMobile: boolean;
	toggleSidebar: () => void;
}) {
	const { buildUrl } = useDashboardNavigation();

	return (
		<SidebarGroup>
			<SidebarGroupLabel className="text-muted-foreground px-2 text-xs font-medium uppercase tracking-wider">
				Tools & Resources
			</SidebarGroupLabel>
			<SidebarGroupContent className="mt-2">
				<SidebarMenu>
					{toolsResources.map((item) => (
						<SidebarMenuItem key={item.href}>
							{item.internal ? (
								<Link
									href={buildUrl(item.href)}
									className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-all duration-200 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
									onClick={() => {
										if (isMobile) {
											toggleSidebar();
										}
									}}
									prefetch={true}
								>
									<item.icon className="h-4 w-4" />
									<span>{item.label}</span>
								</Link>
							) : (
								<a
									href={item.href}
									target="_blank"
									rel="noopener noreferrer"
									className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-all duration-200 text-muted-foreground hover:bg-accent hover:text-accent-foreground group"
									onClick={() => {
										if (isMobile) {
											toggleSidebar();
										}
									}}
								>
									<item.icon className="h-4 w-4" />
									<span>{item.label}</span>
									<ExternalLink className="ml-auto h-3 w-3 text-muted-foreground group-hover:text-foreground transition-colors" />
								</a>
							)}
						</SidebarMenuItem>
					))}
				</SidebarMenu>
			</SidebarGroupContent>
		</SidebarGroup>
	);
}

function ThemeSelect() {
	const { theme, setTheme } = useTheme();

	return (
		<Select value={theme} onValueChange={setTheme}>
			<SelectTrigger className="w-full">
				<SelectValue placeholder="Select theme" />
			</SelectTrigger>
			<SelectContent>
				<SelectItem value="light">
					<div className="flex items-center">
						<SunIcon className="mr-2 h-4 w-4" />
						Light
					</div>
				</SelectItem>
				<SelectItem value="dark">
					<div className="flex items-center">
						<MoonIcon className="mr-2 h-4 w-4" />
						Dark
					</div>
				</SelectItem>
				<SelectItem value="system">
					<div className="flex items-center">
						<ComputerIcon className="mr-2 h-4 w-4" />
						System (default)
					</div>
				</SelectItem>
			</SelectContent>
		</Select>
	);
}

function UserDropdownMenu({
	user,
	isMobile,
	toggleSidebar,
	onLogout,
}: {
	user: User;
	isMobile: boolean;
	toggleSidebar: () => void;
	onLogout: () => void;
}) {
	const { buildUrl } = useDashboardNavigation();
	const searchParams = useSearchParams();

	const getUserInitials = () => {
		if (!user?.name) {
			return "U";
		}
		return user.name
			.split(" ")
			.map((n: string) => n[0])
			.join("")
			.toUpperCase()
			.slice(0, 2);
	};

	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<SidebarMenuButton
						size="lg"
						className="data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"
					/>
				}
			>
				<div className="flex aspect-square size-8 items-center justify-center rounded-lg bg-sidebar-primary text-sidebar-primary-foreground">
					<span className="text-xs font-semibold">{getUserInitials()}</span>
				</div>
				<div className="grid flex-1 text-left text-sm leading-tight">
					<span className="truncate font-semibold">{user?.name}</span>
					<span className="truncate text-xs text-muted-foreground">
						{user?.email}
					</span>
				</div>
				<ChevronUp className="ml-auto size-4" />
			</DropdownMenuTrigger>
			<DropdownMenuContent
				className="w-(--anchor-width) min-w-56 rounded-lg"
				side="top"
				align="end"
				sideOffset={4}
			>
				<div className="p-2">
					<ThemeSelect />
				</div>
				<DropdownMenuSeparator />
				{USER_MENU_ITEMS.map((item) => (
					<DropdownMenuItem
						key={item.href}
						render={
							<Link
								href={
									"search" in item
										? buildUrlWithParams(
												buildUrl(item.href),
												searchParams,
												item.search,
											)
										: buildUrl(item.href)
								}
								onClick={() => {
									if (isMobile) {
										toggleSidebar();
									}
								}}
								prefetch={true}
							/>
						}
					>
						<item.icon className="mr-2 h-4 w-4" />
						{item.label}
					</DropdownMenuItem>
				))}
				<DropdownMenuSeparator />
				<DropdownMenuItem onClick={onLogout}>
					<span>Log out</span>
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function DashboardSidebar({
	organizations,
	onSelectOrganization,
	onOrganizationCreated,
	selectedOrganization,
}: DashboardSidebarProps) {
	const { isMobile, toggleSidebar } = useSidebar();
	const pathname = usePathname();
	const searchParams = useSearchParams();
	const params = useParams();
	const router = useRouter();
	const { capture, reset } = useAnalytics();
	const queryClient = useQueryClient();
	const { signOut } = useAuth();
	const [_showUpgradeCTA, _setShowUpgradeCTA] = useState(true);
	const [_ctaLoaded, _setCTALoaded] = useState(false);

	const { user } = useUser({
		redirectTo: "/login",
		redirectWhen: "unauthenticated",
	});

	// Check localStorage for dismissed CTA state after hydration
	useEffect(() => {
		const dismissed = localStorage.getItem("upgradeCTA_dismissed");
		if (dismissed) {
			try {
				const dismissedData = JSON.parse(dismissed);
				const now = Date.now();
				// Check if 2 weeks (14 days) have passed
				if (now - dismissedData.timestamp < 14 * 24 * 60 * 60 * 1000) {
					_setShowUpgradeCTA(false); // Still within 2 weeks, keep hidden
				} else {
					// Expired, remove from localStorage
					localStorage.removeItem("upgradeCTA_dismissed");
				}
			} catch {
				// Invalid JSON, remove the item
				localStorage.removeItem("upgradeCTA_dismissed");
			}
		}
		_setCTALoaded(true);
	}, []);

	// selectedOrganization is now passed as a prop from the layout

	// Update isActive function to work with new route structure
	const isActive = (path: string): boolean => {
		if (path === "") {
			// For dashboard home, check if we're at the base dashboard route
			return Boolean(
				params.orgId &&
					params.projectId &&
					pathname === `/dashboard/${params.orgId}/${params.projectId}`,
			);
		}
		// For other paths, check if pathname ends with the path
		return pathname.endsWith(`/${path}`);
	};

	const toolsResources = useMemo(
		() => [
			{
				href: "https://docs.meetploy.com",
				label: "Docs",
				icon: ExternalLink,
				internal: false,
			},
		],
		[],
	);

	const _hideCreditCTA = () => {
		_setShowUpgradeCTA(false);
		// Persist dismissal in localStorage with timestamp
		if (typeof window !== "undefined") {
			localStorage.setItem(
				"upgradeCTA_dismissed",
				JSON.stringify({
					timestamp: Date.now(),
				}),
			);
		}
	};

	const logout = async () => {
		capture("logout_completed", { location: "dashboard_sidebar" });
		reset();

		// Clear last used project cookies before signing out
		try {
			await clearLastUsedProjectCookiesAction();
		} catch (error) {
			console.error("Failed to clear last used project cookies:", error);
		}

		await signOut({
			fetchOptions: {
				onSuccess: () => {
					queryClient.clear();
					router.push("/login");
				},
			},
		});
	};

	const handleNavClick = () => {
		if (isMobile) {
			toggleSidebar();
		}
	};

	if (!user) {
		return null;
	}

	// Check if we're on a project page by checking if projectId param exists
	const isProjectPage = !!params.projectId;

	return (
		<Sidebar variant="inset" collapsible="icon">
			<DashboardSidebarHeader
				organizations={organizations}
				selectedOrganization={selectedOrganization}
				onSelectOrganization={onSelectOrganization}
				onOrganizationCreated={onOrganizationCreated}
			/>
			<SidebarContent>
				{isProjectPage && (
					<SidebarGroup>
						<SidebarGroupLabel className="text-muted-foreground px-2 text-xs font-medium uppercase tracking-wider">
							Project
						</SidebarGroupLabel>
						<SidebarGroupContent className="mt-2">
							<SidebarMenu>
								{PROJECT_NAVIGATION.map((item) => (
									<NavigationItem
										key={item.href}
										item={item}
										isActive={isActive}
										onClick={handleNavClick}
									/>
								))}
								<ProjectResourcesSection
									isActive={isActive}
									onNavClick={handleNavClick}
								/>
								<ProjectSettingsSection
									isActive={isActive}
									isMobile={isMobile}
									toggleSidebar={toggleSidebar}
								/>
							</SidebarMenu>
						</SidebarGroupContent>
					</SidebarGroup>
				)}

				{!isProjectPage && (
					<OrganizationSection
						isActive={isActive}
						isMobile={isMobile}
						toggleSidebar={toggleSidebar}
						searchParams={searchParams}
					/>
				)}

				<ToolsResourcesSection
					toolsResources={toolsResources}
					isMobile={isMobile}
					toggleSidebar={toggleSidebar}
				/>
			</SidebarContent>

			<SidebarFooter>
				<SidebarMenu>
					<SidebarMenuItem>
						<UserDropdownMenu
							user={user}
							isMobile={isMobile}
							toggleSidebar={toggleSidebar}
							onLogout={() => void logout()}
						/>
					</SidebarMenuItem>
				</SidebarMenu>
			</SidebarFooter>
		</Sidebar>
	);
}
