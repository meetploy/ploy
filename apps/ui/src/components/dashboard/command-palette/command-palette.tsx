"use client";

import {
	Archive,
	BarChart3,
	Boxes,
	Clock,
	CornerDownLeft,
	Database,
	FolderKanban,
	FolderOpen,
	GitBranchPlus,
	GitCommit,
	Globe,
	KeyRound,
	LayoutDashboard,
	ListChecks,
	Loader2,
	Mail,
	ScrollText,
	Search,
	Settings,
	Sparkles,
	Users,
	Zap,
} from "lucide-react";
import { useParams, usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useDashboardNavigation } from "@/hooks/useDashboardNavigation";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useAppConfig } from "@/lib/config";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import {
	cn,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
} from "@meetploy/storybook";

import { ChatView } from "./chat-view";
import { RESOURCE_KIND_META } from "./resource-kinds";
import { useAiChat } from "./use-ai-chat";

import type { SearchResourceKind } from "@meetploy/shared";
import type { LucideIcon } from "lucide-react";
import type { KeyboardEvent } from "react";

interface PageEntry {
	href: string;
	label: string;
	keywords?: string;
	icon: LucideIcon;
}

const ORGANIZATION_PAGES: readonly PageEntry[] = [
	{
		href: "overview",
		label: "Overview",
		keywords: "projects home",
		icon: FolderKanban,
	},
	{
		href: "deployments",
		label: "Deployments",
		keywords: "builds history",
		icon: GitCommit,
	},
	{ href: "logs", label: "Logs", icon: ScrollText },
	{
		href: "analytics",
		label: "Analytics",
		keywords: "traffic metrics",
		icon: BarChart3,
	},
	{ href: "team", label: "Team", keywords: "members invite", icon: Users },
	{ href: "domains", label: "Domains", keywords: "dns", icon: Globe },
	{
		href: "email",
		label: "Email",
		keywords: "smtp sending domains receiving inbound inbox routes messages",
		icon: Mail,
	},
	{
		href: "databases",
		label: "Databases",
		keywords: "sql sqlite",
		icon: Database,
	},
	{ href: "auth", label: "Auth", keywords: "users login", icon: KeyRound },
	{
		href: "queues",
		label: "Queues",
		keywords: "jobs messages",
		icon: ListChecks,
	},
	{ href: "state", label: "State", icon: Archive },
	{ href: "cache", label: "Cache", keywords: "kv", icon: Zap },
	{
		href: "file-storage",
		label: "File Storage",
		keywords: "files buckets",
		icon: FolderOpen,
	},
	{ href: "workflows", label: "Workflows", icon: GitBranchPlus },
	{ href: "crons", label: "Crons", keywords: "schedule", icon: Clock },
	{
		href: "settings/preferences",
		label: "Organization Settings",
		keywords: "preferences",
		icon: Settings,
	},
	{
		href: "settings/billing",
		label: "Billing",
		keywords: "plan invoices",
		icon: Settings,
	},
];

const PROJECT_PAGES: readonly PageEntry[] = [
	{
		href: "",
		label: "Project Dashboard",
		keywords: "home",
		icon: LayoutDashboard,
	},
	{
		href: "deployments",
		label: "Deployments",
		keywords: "builds",
		icon: GitCommit,
	},
	{ href: "logs", label: "Logs", icon: ScrollText },
	{
		href: "analytics",
		label: "Analytics",
		keywords: "traffic",
		icon: BarChart3,
	},
	{
		href: "email",
		label: "Email",
		keywords: "receiving inbound inbox routes messages",
		icon: Mail,
	},
	{ href: "database", label: "Database", keywords: "sql", icon: Database },
	{ href: "queues", label: "Queues", icon: ListChecks },
	{ href: "state", label: "State", icon: Archive },
	{ href: "cache", label: "Cache", icon: Zap },
	{ href: "file-storage", label: "File Storage", icon: FolderOpen },
	{ href: "workflows", label: "Workflows", icon: GitBranchPlus },
	{ href: "crons", label: "Crons", icon: Clock },
	{ href: "sandboxes", label: "Sandboxes", icon: Boxes },
	{
		href: "settings/preferences",
		label: "Project Settings",
		keywords: "preferences",
		icon: Settings,
	},
	{
		href: "settings/source",
		label: "Source",
		keywords: "git repository",
		icon: Settings,
	},
	{ href: "settings/domains", label: "Custom Domains", icon: Globe },
	{
		href: "settings/variables",
		label: "Environment Variables",
		keywords: "env secrets",
		icon: Settings,
	},
];

const AI_SUGGESTIONS = [
	"Show my recent deployments",
	"Any failed deployments?",
	"Check for errors in logs",
	"Show analytics for today",
];

interface PaletteItem {
	id: string;
	group: string;
	label: string;
	sublabel?: string;
	icon: LucideIcon;
	hint?: string;
	run: () => void;
}

function matchesPage(page: PageEntry, query: string): boolean {
	const haystack = `${page.label} ${page.keywords ?? ""}`.toLowerCase();
	return query
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean)
		.every((word) => haystack.includes(word));
}

function Kbd({ children }: { children: React.ReactNode }) {
	return (
		<kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-border bg-muted px-1.5 font-mono text-[10px] font-medium text-muted-foreground">
			{children}
		</kbd>
	);
}

function PaletteRow({
	item,
	active,
	onHover,
}: {
	item: PaletteItem;
	active: boolean;
	onHover: () => void;
}) {
	const Icon = item.icon;
	return (
		<button
			type="button"
			id={item.id}
			role="option"
			aria-selected={active}
			data-active={active || undefined}
			onClick={item.run}
			onMouseMove={onHover}
			className={cn(
				"group flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors",
				active ? "bg-accent" : "hover:bg-accent/60",
			)}
		>
			<div
				className={cn(
					"flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md",
					active
						? "bg-primary/10 text-primary"
						: "bg-muted text-muted-foreground",
				)}
			>
				<Icon className="h-4 w-4" />
			</div>
			<div className="min-w-0 flex-1">
				<div className="truncate text-sm font-medium text-foreground">
					{item.label}
				</div>
				{item.sublabel && (
					<div className="truncate text-xs text-muted-foreground">
						{item.sublabel}
					</div>
				)}
			</div>
			{item.hint && (
				<span className="hidden text-[11px] text-muted-foreground sm:inline">
					{item.hint}
				</span>
			)}
			<CornerDownLeft
				className={cn(
					"h-3.5 w-3.5 flex-shrink-0 text-muted-foreground transition-opacity",
					active ? "opacity-100" : "opacity-0",
				)}
			/>
		</button>
	);
}

export function CommandPalette({ className }: { className?: string }) {
	const config = useAppConfig();
	const router = useRouter();
	const pathname = usePathname();
	const api = useApi();
	const params = useParams();
	const { selectedOrganization, selectedProject } = useDashboardContext();
	const { orgId } = useDashboardNavigation();
	// Only treat the user as "inside a project" when the route says so; the
	// dashboard state falls back to the last-used project everywhere else.
	const projectId =
		typeof params.projectId === "string" ? params.projectId : null;

	const [open, setOpen] = useState(false);
	const [view, setView] = useState<"search" | "chat">("search");
	const [query, setQuery] = useState("");
	const [activeIndex, setActiveIndex] = useState(0);
	const listRef = useRef<HTMLDivElement | null>(null);
	const openRef = useRef(open);
	openRef.current = open;

	const trimmedQuery = query.trim();
	const debouncedQuery = useDebouncedValue(trimmedQuery, 150);

	const chat = useAiChat({
		apiUrl: config.apiUrl,
		organizationId: selectedOrganization?.id ?? orgId ?? null,
		projectId,
		currentPath: pathname,
	});

	const { data: searchData, isFetching: isSearching } = api.useQuery(
		"get",
		"/search",
		{
			params: {
				query: { q: debouncedQuery, organizationId: orgId ?? undefined },
			},
		},
		{
			enabled: open && view === "search" && debouncedQuery.length > 0,
			placeholderData: (previous) => previous,
			staleTime: 30 * 1000,
		},
	);

	const close = useCallback(() => {
		setOpen(false);
	}, []);

	// Reset to a fresh search when opening rather than on close: swapping the
	// popup contents during the exit animation leaves the dialog mounted.
	const setOpenState = useCallback((next: boolean) => {
		if (next) {
			setView("search");
			setQuery("");
			setActiveIndex(0);
		}
		setOpen(next);
	}, []);

	const navigate = useCallback(
		(path: string) => {
			router.push(path);
			setOpen(false);
		},
		[router],
	);

	const askAi = useCallback(
		(text: string) => {
			setView("chat");
			setQuery("");
			void chat.sendMessage(text);
		},
		[chat],
	);

	const items = useMemo<PaletteItem[]>(() => {
		const result: PaletteItem[] = [];
		const orgBase = orgId ? `/dashboard/${orgId}` : null;
		const projectBase = orgBase && projectId ? `${orgBase}/${projectId}` : null;

		const pageItems = (
			pages: readonly PageEntry[],
			base: string,
			group: string,
			prefix: string,
		) =>
			pages
				.filter(
					(page) =>
						prefix !== "project" ||
						page.href !== "email" ||
						selectedProject?.kind === "dynamic",
				)
				.filter((page) => !trimmedQuery || matchesPage(page, trimmedQuery))
				.map<PaletteItem>((page) => ({
					id: `${prefix}-${page.href || "root"}`,
					group,
					label: page.label,
					sublabel: trimmedQuery
						? `${prefix === "project" ? (selectedProject?.name ?? "Project") : (selectedOrganization?.name ?? "Organization")} page`
						: undefined,
					icon: page.icon,
					run: () => {
						navigate(page.href ? `${base}/${page.href}` : base);
					},
				}));

		if (trimmedQuery) {
			const results =
				debouncedQuery === trimmedQuery ? (searchData?.results ?? []) : [];
			const grouped: Partial<Record<SearchResourceKind, typeof results>> = {};
			for (const hit of results) {
				(grouped[hit.kind] ??= []).push(hit);
			}
			for (const kind of Object.keys(grouped) as SearchResourceKind[]) {
				const meta = RESOURCE_KIND_META[kind];
				for (const hit of grouped[kind] ?? []) {
					const crossOrg = hit.organizationId !== orgId;
					result.push({
						id: `${kind}-${hit.id}`,
						group: meta.plural,
						label: hit.name,
						sublabel: [hit.description, crossOrg ? hit.organizationName : null]
							.filter(Boolean)
							.join(" · "),
						icon: meta.icon,
						hint: hit.matchedBy === "id" ? "ID match" : undefined,
						run: () => {
							navigate(hit.path);
						},
					});
				}
			}
			if (projectBase) {
				result.push(
					...pageItems(PROJECT_PAGES, projectBase, "Pages", "project"),
				);
			}
			if (orgBase) {
				result.push(...pageItems(ORGANIZATION_PAGES, orgBase, "Pages", "org"));
			}
			result.push({
				id: "ask-ai",
				group: "Ask AI",
				label: `Ask AI: "${trimmedQuery}"`,
				sublabel: selectedOrganization
					? "Get an answer using your deployments, logs and analytics"
					: "Select an organization to use the AI assistant",
				icon: Sparkles,
				run: () => {
					if (selectedOrganization) {
						askAi(trimmedQuery);
					}
				},
			});
			return result;
		}

		if (projectBase) {
			result.push(
				...pageItems(
					PROJECT_PAGES.slice(0, 6),
					projectBase,
					selectedProject?.name ?? "Project",
					"project",
				),
			);
		}
		if (orgBase) {
			result.push(
				...pageItems(
					ORGANIZATION_PAGES.slice(0, 8),
					orgBase,
					selectedOrganization?.name ?? "Organization",
					"org",
				),
			);
		}
		if (chat.messages.length > 0) {
			result.push({
				id: "continue-chat",
				group: "Ask AI",
				label: "Continue conversation",
				sublabel: chat.messages[chat.messages.length - 1]?.content.slice(0, 80),
				icon: Sparkles,
				run: () => {
					setView("chat");
				},
			});
		}
		for (const suggestion of AI_SUGGESTIONS) {
			result.push({
				id: `suggestion-${suggestion}`,
				group: "Ask AI",
				label: suggestion,
				icon: Sparkles,
				run: () => {
					if (selectedOrganization) {
						askAi(suggestion);
					}
				},
			});
		}
		return result;
	}, [
		orgId,
		projectId,
		trimmedQuery,
		debouncedQuery,
		searchData?.results,
		selectedOrganization,
		selectedProject?.name,
		selectedProject?.kind,
		chat.messages,
		navigate,
		askAi,
	]);

	const groups = useMemo(() => {
		const ordered: {
			name: string;
			items: { item: PaletteItem; index: number }[];
		}[] = [];
		items.forEach((item, index) => {
			let group = ordered.find((entry) => entry.name === item.group);
			if (!group) {
				group = { name: item.group, items: [] };
				ordered.push(group);
			}
			group.items.push({ item, index });
		});
		return ordered;
	}, [items]);

	useEffect(() => {
		setActiveIndex(0);
	}, [trimmedQuery, items.length]);

	useEffect(() => {
		const active = items[activeIndex];
		if (!active) {
			return;
		}
		listRef.current
			?.querySelector<HTMLElement>(`[id="${CSS.escape(active.id)}"]`)
			?.scrollIntoView({ block: "nearest" });
	}, [activeIndex, items]);

	useEffect(() => {
		const handleKeyDown = (event: globalThis.KeyboardEvent) => {
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
				event.preventDefault();
				setOpenState(!openRef.current);
			}
		};
		document.addEventListener("keydown", handleKeyDown);
		return () => {
			document.removeEventListener("keydown", handleKeyDown);
		};
	}, [setOpenState]);

	const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "ArrowDown") {
			event.preventDefault();
			setActiveIndex((index) =>
				items.length ? (index + 1) % items.length : 0,
			);
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			setActiveIndex((index) =>
				items.length ? (index - 1 + items.length) % items.length : 0,
			);
		} else if (event.key === "Home") {
			event.preventDefault();
			setActiveIndex(0);
		} else if (event.key === "End") {
			event.preventDefault();
			setActiveIndex(Math.max(items.length - 1, 0));
		} else if (event.key === "Enter") {
			event.preventDefault();
			items[activeIndex]?.run();
		}
	};

	const showEmpty =
		trimmedQuery.length > 0 &&
		debouncedQuery === trimmedQuery &&
		!isSearching &&
		items.length === 1;

	return (
		<>
			<button
				type="button"
				onClick={() => {
					setOpenState(true);
				}}
				aria-label="Search or ask AI"
				className={cn(
					"group flex h-9 w-full items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 text-left text-sm text-muted-foreground transition-colors hover:border-ring/60 hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
					className,
				)}
			>
				<Search className="h-4 w-4 flex-shrink-0" />
				<span className="flex-1 truncate">
					<span className="hidden lg:inline">
						Search projects, databases, deployments… or ask AI
					</span>
					<span className="lg:hidden">Search or ask AI</span>
				</span>
				<span className="hidden items-center gap-1 sm:flex">
					<Sparkles className="h-3.5 w-3.5 text-primary" />
					<Kbd>⌘K</Kbd>
				</span>
			</button>

			<Dialog open={open} onOpenChange={setOpenState}>
				<DialogContent
					showCloseButton={false}
					className="top-[12vh] flex max-h-[76vh] w-[92vw] -translate-y-0 flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-2xl"
				>
					<DialogTitle className="sr-only">Search or ask AI</DialogTitle>
					<DialogDescription className="sr-only">
						Find organizations, projects, deployments and resources by name or
						ID, jump to a page, or ask the AI assistant.
					</DialogDescription>

					{view === "search" ? (
						<>
							<div className="flex items-center gap-3 border-b border-border px-4">
								{isSearching ? (
									<Loader2 className="h-4 w-4 flex-shrink-0 animate-spin text-muted-foreground" />
								) : (
									<Search className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
								)}
								<input
									autoFocus
									type="text"
									role="combobox"
									aria-expanded
									aria-controls="command-palette-list"
									aria-activedescendant={items[activeIndex]?.id}
									aria-autocomplete="list"
									placeholder="Search by name or ID, jump to a page, or ask AI…"
									value={query}
									onChange={(event) => {
										setQuery(event.target.value);
									}}
									onKeyDown={handleKeyDown}
									className="h-12 flex-1 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground"
								/>
								<Kbd>ESC</Kbd>
							</div>

							<div
								ref={listRef}
								id="command-palette-list"
								role="listbox"
								className="flex-1 overflow-y-auto p-2"
							>
								{showEmpty && (
									<p className="px-3 py-3 text-xs text-muted-foreground">
										No organizations, projects, resources or pages match &ldquo;
										{trimmedQuery}&rdquo;. Try an exact ID, or ask AI below.
									</p>
								)}
								{groups.map((group) => (
									<section key={group.name} className="mb-2 last:mb-0">
										<h3 className="px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
											{group.name}
										</h3>
										<div className="space-y-0.5">
											{group.items.map(({ item, index }) => (
												<PaletteRow
													key={item.id}
													item={item}
													active={index === activeIndex}
													onHover={() => {
														setActiveIndex(index);
													}}
												/>
											))}
										</div>
									</section>
								))}
							</div>

							<div className="flex items-center gap-4 border-t border-border px-4 py-2 text-[11px] text-muted-foreground">
								<span className="flex items-center gap-1.5">
									<Kbd>↑</Kbd>
									<Kbd>↓</Kbd>
									Navigate
								</span>
								<span className="flex items-center gap-1.5">
									<Kbd>
										<CornerDownLeft className="h-3 w-3" />
									</Kbd>
									Open
								</span>
								<span className="ml-auto flex items-center gap-1.5">
									<Sparkles className="h-3 w-3 text-primary" />
									Type a question to ask AI
								</span>
							</div>
						</>
					) : (
						<ChatView
							messages={chat.messages}
							isLoading={chat.isLoading}
							streamingToolCalls={chat.streamingToolCalls}
							canChat={!!selectedOrganization}
							onSend={chat.sendMessage}
							onBack={() => {
								setView("search");
							}}
							onClear={chat.clear}
							onNavigate={close}
						/>
					)}
				</DialogContent>
			</Dialog>
		</>
	);
}
