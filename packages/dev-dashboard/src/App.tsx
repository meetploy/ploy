import { useQuery } from "@tanstack/react-query";
import {
	Archive,
	Bell,
	Boxes,
	Database,
	FolderOpen,
	GitBranch,
	Inbox,
	Info,
	Loader2,
	Mail,
	Shield,
	Timer,
	Zap,
} from "lucide-react";
import { Link, Navigate, Route, Routes, useLocation } from "react-router-dom";

import { fetchConfig } from "@/lib/api";
import { AuthDatabasePage } from "@/pages/AuthDatabasePage";
import { AuthEmailsPage } from "@/pages/AuthEmailsPage";
import { CachePage } from "@/pages/CachePage";
import { CronPage } from "@/pages/CronPage";
import { DatabasePage } from "@/pages/DatabasePage";
import { FileStoragePage } from "@/pages/FileStoragePage";
import { QueuesPage } from "@/pages/QueuesPage";
import { SandboxesPage } from "@/pages/SandboxesPage";
import { StatePage } from "@/pages/StatePage";
import { TimersPage } from "@/pages/TimersPage";
import { WorkflowExecutionPage } from "@/pages/WorkflowExecutionPage";
import { WorkflowsPage } from "@/pages/WorkflowsPage";

import { Button, cn } from "@meetploy/storybook";

function Sidebar() {
	const location = useLocation();

	const { data: config, isLoading } = useQuery({
		queryKey: ["config"],
		queryFn: fetchConfig,
		staleTime: 60000,
	});

	const dbBindings = config?.db ? Object.keys(config.db) : [];
	const queueBindings = config?.queue ? Object.keys(config.queue) : [];
	const stateBindings = config?.state ? Object.keys(config.state) : [];
	const cacheBindings = config?.cache ? Object.keys(config.cache) : [];
	const fsBindings = config?.fs ? Object.keys(config.fs) : [];
	const workflowBindings = config?.workflow ? Object.keys(config.workflow) : [];
	const cronBindings = config?.cron ? Object.keys(config.cron) : [];
	const timerBindings = config?.timer ? Object.keys(config.timer) : [];
	const sandboxBindings = config?.sandbox ? Object.keys(config.sandbox) : [];

	return (
		<aside className="fixed inset-y-0 left-0 z-10 w-64 flex flex-col border-r bg-background">
			<div className="flex h-14 items-center border-b px-4">
				<Link to="/" className="flex items-center gap-2 font-semibold">
					<div className="flex h-8 w-8 items-center justify-center rounded-md bg-primary text-primary-foreground">
						P
					</div>
					<span>Ploy Dev</span>
				</Link>
			</div>
			<nav className="flex-1 overflow-auto p-4">
				{isLoading ? (
					<div className="flex items-center justify-center py-8">
						<Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
					</div>
				) : (
					<div className="space-y-6">
						{/* Database Section */}
						{dbBindings.length > 0 && (
							<div>
								<h3 className="mb-2 px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
									Database
								</h3>
								<div className="space-y-1">
									{dbBindings.map((binding) => {
										const isActive = location.pathname === `/db/${binding}`;
										return (
											<Link key={binding} to={`/db/${binding}`}>
												<Button
													variant={isActive ? "secondary" : "ghost"}
													className={cn(
														"w-full justify-start",
														isActive && "bg-muted",
													)}
												>
													<Database className="mr-2 h-4 w-4" />
													{binding}
												</Button>
											</Link>
										);
									})}
								</div>
							</div>
						)}

						{/* Auth Section */}
						{config?.auth && (
							<div>
								<h3 className="mb-2 px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
									Auth
								</h3>
								<div className="space-y-1">
									<Link to="/auth">
										<Button
											variant={
												location.pathname === "/auth" ? "secondary" : "ghost"
											}
											className={cn(
												"w-full justify-start",
												location.pathname === "/auth" && "bg-muted",
											)}
										>
											<Shield className="mr-2 h-4 w-4" />
											<span className="flex-1 text-left">
												{config.auth.binding}
											</span>
											<Info
												className="h-3.5 w-3.5 text-muted-foreground"
												title="Ploy Auth tables (users & sessions)"
											/>
										</Button>
									</Link>
								</div>
							</div>
						)}

						{(config?.auth || config?.email) && (
							<div>
								<h3 className="mb-2 px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
									Email
								</h3>
								<div className="space-y-1">
									<Link to="/auth/emails">
										<Button
											variant={
												location.pathname === "/auth/emails"
													? "secondary"
													: "ghost"
											}
											className={cn(
												"w-full justify-start",
												location.pathname === "/auth/emails" && "bg-muted",
											)}
										>
											<Mail className="mr-2 h-4 w-4" />
											Emails
										</Button>
									</Link>
								</div>
							</div>
						)}

						{/* Queue Section */}
						{queueBindings.length > 0 && (
							<div>
								<h3 className="mb-2 px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
									Queues
								</h3>
								<div className="space-y-1">
									{queueBindings.map((binding) => {
										const isActive = location.pathname === `/queues/${binding}`;
										return (
											<Link key={binding} to={`/queues/${binding}`}>
												<Button
													variant={isActive ? "secondary" : "ghost"}
													className={cn(
														"w-full justify-start",
														isActive && "bg-muted",
													)}
												>
													<Inbox className="mr-2 h-4 w-4" />
													{binding}
												</Button>
											</Link>
										);
									})}
								</div>
							</div>
						)}

						{/* State Section */}
						{stateBindings.length > 0 && (
							<div>
								<h3 className="mb-2 px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
									State
								</h3>
								<div className="space-y-1">
									{stateBindings.map((binding) => {
										const isActive = location.pathname === `/state/${binding}`;
										return (
											<Link key={binding} to={`/state/${binding}`}>
												<Button
													variant={isActive ? "secondary" : "ghost"}
													className={cn(
														"w-full justify-start",
														isActive && "bg-muted",
													)}
												>
													<Archive className="mr-2 h-4 w-4" />
													{binding}
												</Button>
											</Link>
										);
									})}
								</div>
							</div>
						)}

						{/* Cache Section */}
						{cacheBindings.length > 0 && (
							<div>
								<h3 className="mb-2 px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
									Cache
								</h3>
								<div className="space-y-1">
									{cacheBindings.map((binding) => {
										const isActive = location.pathname === `/cache/${binding}`;
										return (
											<Link key={binding} to={`/cache/${binding}`}>
												<Button
													variant={isActive ? "secondary" : "ghost"}
													className={cn(
														"w-full justify-start",
														isActive && "bg-muted",
													)}
												>
													<Zap className="mr-2 h-4 w-4" />
													{binding}
												</Button>
											</Link>
										);
									})}
								</div>
							</div>
						)}

						{/* File Storage Section */}
						{fsBindings.length > 0 && (
							<div>
								<h3 className="mb-2 px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
									File Storage
								</h3>
								<div className="space-y-1">
									{fsBindings.map((binding) => {
										const isActive = location.pathname === `/fs/${binding}`;
										return (
											<Link key={binding} to={`/fs/${binding}`}>
												<Button
													variant={isActive ? "secondary" : "ghost"}
													className={cn(
														"w-full justify-start",
														isActive && "bg-muted",
													)}
												>
													<FolderOpen className="mr-2 h-4 w-4" />
													{binding}
												</Button>
											</Link>
										);
									})}
								</div>
							</div>
						)}

						{/* Workflow Section */}
						{workflowBindings.length > 0 && (
							<div>
								<h3 className="mb-2 px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
									Workflows
								</h3>
								<div className="space-y-1">
									{workflowBindings.map((binding) => {
										const isActive = location.pathname.startsWith(
											`/workflows/${binding}`,
										);
										return (
											<Link key={binding} to={`/workflows/${binding}`}>
												<Button
													variant={isActive ? "secondary" : "ghost"}
													className={cn(
														"w-full justify-start",
														isActive && "bg-muted",
													)}
												>
													<GitBranch className="mr-2 h-4 w-4" />
													{binding}
												</Button>
											</Link>
										);
									})}
								</div>
							</div>
						)}

						{/* Cron Section */}
						{cronBindings.length > 0 && (
							<div>
								<h3 className="mb-2 px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
									Cron
								</h3>
								<div className="space-y-1">
									{cronBindings.map((binding) => {
										const isActive = location.pathname === `/cron/${binding}`;
										return (
											<Link key={binding} to={`/cron/${binding}`}>
												<Button
													variant={isActive ? "secondary" : "ghost"}
													className={cn(
														"w-full justify-start",
														isActive && "bg-muted",
													)}
												>
													<Timer className="mr-2 h-4 w-4" />
													{binding}
												</Button>
											</Link>
										);
									})}
								</div>
							</div>
						)}

						{/* Timers Section */}
						{timerBindings.length > 0 && (
							<div>
								<h3 className="mb-2 px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
									Timers
								</h3>
								<div className="space-y-1">
									{timerBindings.map((binding) => {
										const isActive = location.pathname === `/timers/${binding}`;
										return (
											<Link key={binding} to={`/timers/${binding}`}>
												<Button
													variant={isActive ? "secondary" : "ghost"}
													className={cn(
														"w-full justify-start",
														isActive && "bg-muted",
													)}
												>
													<Bell className="mr-2 h-4 w-4" />
													{binding}
												</Button>
											</Link>
										);
									})}
								</div>
							</div>
						)}

						{/* Sandboxes Section */}
						{sandboxBindings.length > 0 && (
							<div>
								<h3 className="mb-2 px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
									Sandboxes
								</h3>
								<div className="space-y-1">
									<Link to="/sandboxes">
										<Button
											variant={
												location.pathname === "/sandboxes"
													? "secondary"
													: "ghost"
											}
											className={cn(
												"w-full justify-start",
												location.pathname === "/sandboxes" && "bg-muted",
											)}
										>
											<Boxes className="mr-2 h-4 w-4" />
											Sandboxes
										</Button>
									</Link>
								</div>
							</div>
						)}

						{dbBindings.length === 0 &&
							queueBindings.length === 0 &&
							stateBindings.length === 0 &&
							cacheBindings.length === 0 &&
							fsBindings.length === 0 &&
							workflowBindings.length === 0 &&
							cronBindings.length === 0 &&
							timerBindings.length === 0 &&
							sandboxBindings.length === 0 &&
							!config?.auth && (
								<div className="px-2 py-4 text-center text-sm text-muted-foreground">
									No bindings configured in ploy.yaml
								</div>
							)}
					</div>
				)}
			</nav>
		</aside>
	);
}

function HomePage() {
	const { data: config, isLoading } = useQuery({
		queryKey: ["config"],
		queryFn: fetchConfig,
		staleTime: 60000,
	});

	// Redirect to first available binding
	if (!isLoading && config) {
		const dbBindings = config.db ? Object.keys(config.db) : [];
		const queueBindings = config.queue ? Object.keys(config.queue) : [];
		const stateBindings = config.state ? Object.keys(config.state) : [];
		const fsBindings = config.fs ? Object.keys(config.fs) : [];
		const workflowBindings = config.workflow
			? Object.keys(config.workflow)
			: [];

		if (dbBindings.length > 0) {
			return <Navigate to={`/db/${dbBindings[0]}`} replace />;
		}
		if (config.auth) {
			return <Navigate to="/auth" replace />;
		}
		if (queueBindings.length > 0) {
			return <Navigate to={`/queues/${queueBindings[0]}`} replace />;
		}
		if (stateBindings.length > 0) {
			return <Navigate to={`/state/${stateBindings[0]}`} replace />;
		}
		const cacheBindings = config.cache ? Object.keys(config.cache) : [];
		if (cacheBindings.length > 0) {
			return <Navigate to={`/cache/${cacheBindings[0]}`} replace />;
		}
		if (fsBindings.length > 0) {
			return <Navigate to={`/fs/${fsBindings[0]}`} replace />;
		}
		if (workflowBindings.length > 0) {
			return <Navigate to={`/workflows/${workflowBindings[0]}`} replace />;
		}
		const cronBindings = config.cron ? Object.keys(config.cron) : [];
		if (cronBindings.length > 0) {
			return <Navigate to={`/cron/${cronBindings[0]}`} replace />;
		}
		const timerBindings = config.timer ? Object.keys(config.timer) : [];
		if (timerBindings.length > 0) {
			return <Navigate to={`/timers/${timerBindings[0]}`} replace />;
		}
		const sandboxBindings = config.sandbox ? Object.keys(config.sandbox) : [];
		if (sandboxBindings.length > 0) {
			return <Navigate to="/sandboxes" replace />;
		}
	}

	return (
		<div className="flex flex-col items-center justify-center h-full">
			<h1 className="text-2xl font-bold mb-4">Ploy Dev Dashboard</h1>
			{isLoading ? (
				<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
			) : (
				<p className="text-muted-foreground">
					Configure database, queue, or workflow bindings in ploy.yaml to get
					started.
				</p>
			)}
		</div>
	);
}

export function App() {
	return (
		<div className="min-h-screen bg-background">
			<Sidebar />
			<main className="pl-64">
				<div className="container mx-auto px-6 py-4">
					<Routes>
						<Route path="/" element={<HomePage />} />
						<Route path="/db/:binding" element={<DatabasePage />} />
						<Route path="/auth" element={<AuthDatabasePage />} />
						<Route path="/auth/emails" element={<AuthEmailsPage />} />
						<Route path="/queues/:binding" element={<QueuesPage />} />
						<Route path="/state/:binding" element={<StatePage />} />
						<Route path="/cache/:binding" element={<CachePage />} />
						<Route path="/fs/:binding" element={<FileStoragePage />} />
						<Route path="/cron/:binding" element={<CronPage />} />
						<Route path="/timers/:binding" element={<TimersPage />} />
						<Route path="/workflows/:binding" element={<WorkflowsPage />} />
						<Route
							path="/workflows/:binding/:executionId"
							element={<WorkflowExecutionPage />}
						/>
						<Route path="/sandboxes" element={<SandboxesPage />} />
					</Routes>
				</div>
			</main>
		</div>
	);
}
