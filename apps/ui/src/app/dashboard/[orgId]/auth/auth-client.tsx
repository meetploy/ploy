"use client";

import { KeyRound, Settings, Users } from "lucide-react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useMemo, useCallback, useState } from "react";

import { useApi } from "@/lib/fetch-client";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
	Label,
	Input,
	Switch,
	Button,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

export type ProjectsResponse =
	paths["/orgs/{id}/projects"]["get"]["responses"][200]["content"]["application/json"];
export type AuthBindingsResponse =
	paths["/orgs/{id}/auth-bindings"]["get"]["responses"][200]["content"]["application/json"];

interface AuthBinding {
	id: string;
	projectId: string;
	projectName: string;
	databaseId: string;
	databaseName: string;
	bindingName: string;
	accessTokenExpiry: number;
	refreshTokenExpiry: number;
	allowSignups: boolean;
	requireEmailVerification: boolean;
	requireName: boolean;
	createdAt: string;
	updatedAt: string;
}

interface Project {
	id: string;
	name: string;
}

interface Props {
	orgId: string;
	initialProjectsData: ProjectsResponse | null;
	initialAuthBindingsData: AuthBindingsResponse | null;
}

function formatDuration(seconds: number): string {
	if (seconds < 60) {
		return `${seconds} seconds`;
	}
	if (seconds < 3600) {
		return `${Math.floor(seconds / 60)} minutes`;
	}
	if (seconds < 86400) {
		const hours = Math.floor(seconds / 3600);
		return `${hours} hour${hours > 1 ? "s" : ""}`;
	}
	const days = Math.floor(seconds / 86400);
	return `${days} day${days > 1 ? "s" : ""}`;
}

function AuthSettingsPanel({
	authBinding,
	onUpdate,
	isUpdating,
}: {
	authBinding: AuthBinding;
	onUpdate: (settings: Partial<AuthBinding>) => void;
	isUpdating: boolean;
}) {
	const [accessTokenExpiry, setAccessTokenExpiry] = useState(
		authBinding.accessTokenExpiry.toString(),
	);
	const [refreshTokenExpiry, setRefreshTokenExpiry] = useState(
		authBinding.refreshTokenExpiry.toString(),
	);
	const [allowSignups, setAllowSignups] = useState(authBinding.allowSignups);
	const [requireEmailVerification, setRequireEmailVerification] = useState(
		authBinding.requireEmailVerification,
	);
	const [requireName, setRequireName] = useState(authBinding.requireName);

	const handleSave = () => {
		onUpdate({
			accessTokenExpiry: parseInt(accessTokenExpiry, 10),
			refreshTokenExpiry: parseInt(refreshTokenExpiry, 10),
			allowSignups,
			requireEmailVerification,
			requireName,
		});
	};

	const hasChanges =
		parseInt(accessTokenExpiry, 10) !== authBinding.accessTokenExpiry ||
		parseInt(refreshTokenExpiry, 10) !== authBinding.refreshTokenExpiry ||
		allowSignups !== authBinding.allowSignups ||
		requireEmailVerification !== authBinding.requireEmailVerification ||
		requireName !== authBinding.requireName;

	return (
		<div className="space-y-6">
			<div className="grid gap-4 md:grid-cols-2">
				<div className="space-y-2">
					<Label htmlFor="accessTokenExpiry">
						Access Token Expiry (seconds)
					</Label>
					<Input
						id="accessTokenExpiry"
						type="number"
						min={60}
						max={86400}
						value={accessTokenExpiry}
						onChange={(e) => {
							setAccessTokenExpiry(e.target.value);
						}}
					/>
					<p className="text-xs text-muted-foreground">
						Current: {formatDuration(parseInt(accessTokenExpiry, 10) || 0)}{" "}
						(min: 1 minute, max: 24 hours)
					</p>
				</div>

				<div className="space-y-2">
					<Label htmlFor="refreshTokenExpiry">
						Refresh Token Expiry (seconds)
					</Label>
					<Input
						id="refreshTokenExpiry"
						type="number"
						min={3600}
						max={7776000}
						value={refreshTokenExpiry}
						onChange={(e) => {
							setRefreshTokenExpiry(e.target.value);
						}}
					/>
					<p className="text-xs text-muted-foreground">
						Current: {formatDuration(parseInt(refreshTokenExpiry, 10) || 0)}{" "}
						(min: 1 hour, max: 90 days)
					</p>
				</div>
			</div>

			<div className="space-y-4">
				<div className="flex items-center justify-between">
					<div className="space-y-0.5">
						<Label>Allow Signups</Label>
						<p className="text-sm text-muted-foreground">
							Allow new users to create accounts
						</p>
					</div>
					<Switch checked={allowSignups} onCheckedChange={setAllowSignups} />
				</div>

				<div className="flex items-center justify-between">
					<div className="space-y-0.5">
						<Label>Require Email Verification</Label>
						<p className="text-sm text-muted-foreground">
							Users must verify their email before accessing the app
						</p>
					</div>
					<Switch
						checked={requireEmailVerification}
						onCheckedChange={setRequireEmailVerification}
					/>
				</div>

				<div className="flex items-center justify-between">
					<div className="space-y-0.5">
						<Label>Require Name</Label>
						<p className="text-sm text-muted-foreground">
							Require users to enter their name during sign up
						</p>
					</div>
					<Switch checked={requireName} onCheckedChange={setRequireName} />
				</div>
			</div>

			<div className="flex justify-end">
				<Button onClick={handleSave} disabled={!hasChanges || isUpdating}>
					{isUpdating ? "Saving..." : "Save Settings"}
				</Button>
			</div>
		</div>
	);
}

export function OrganizationAuthClient({
	orgId,
	initialProjectsData,
	initialAuthBindingsData,
}: Props) {
	const api = useApi();
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const projectIdParam = searchParams.get("project");

	const updateProjectQueryParam = useCallback(
		(projectId: string) => {
			const params = new URLSearchParams(searchParams.toString());
			params.set("project", projectId);
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
		},
		[searchParams, router, pathname],
	);

	// Fetch projects for the organization
	const { data: projectsData, isLoading: isLoadingProjects } = api.useQuery(
		"get",
		"/orgs/{id}/projects",
		{
			params: {
				path: {
					id: orgId,
				},
			},
		},
		{
			enabled: !!orgId,
			initialData: initialProjectsData ?? undefined,
		},
	);

	const projects = useMemo(
		() => (projectsData?.projects as Project[]) ?? [],
		[projectsData?.projects],
	);

	// Derive selected project ID from URL or default to "all"
	const selectedProjectId = useMemo(() => {
		if (projectIdParam === "all") {
			return "all";
		}
		if (projectIdParam && projects.some((p) => p.id === projectIdParam)) {
			return projectIdParam;
		}
		return "all";
	}, [projects, projectIdParam]);

	// The server prefetches auth bindings for the default view only (no project
	// filter). Seed the query with that data so the first render shows real
	// content; filtered queries fetch fresh on the client.
	const isDefaultAuthBindingsQuery = selectedProjectId === "all";

	// Fetch auth bindings
	const { data, isLoading, refetch } = api.useQuery(
		"get",
		"/orgs/{id}/auth-bindings",
		{
			params: {
				path: {
					id: orgId,
				},
				query: {
					projectId:
						selectedProjectId !== "all" ? selectedProjectId : undefined,
				},
			},
		},
		{
			enabled: !!orgId,
			initialData: isDefaultAuthBindingsQuery
				? (initialAuthBindingsData ?? undefined)
				: undefined,
		},
	);

	const authBindings = useMemo(
		() => (data?.authBindings as AuthBinding[]) ?? [],
		[data?.authBindings],
	);

	// Update mutation
	const updateMutation = api.useMutation(
		"patch",
		"/orgs/{id}/auth-bindings/{authBindingId}",
	);

	const [selectedAuthBindingId, setSelectedAuthBindingId] = useState<
		string | null
	>(null);

	// Set default selected auth binding
	const currentAuthBinding = useMemo(() => {
		if (selectedAuthBindingId) {
			return authBindings.find((b) => b.id === selectedAuthBindingId);
		}
		return authBindings[0];
	}, [authBindings, selectedAuthBindingId]);

	const handleUpdateSettings = async (settings: Partial<AuthBinding>) => {
		if (!currentAuthBinding || !orgId) {
			return;
		}

		await updateMutation.mutateAsync({
			params: {
				path: {
					id: orgId,
					authBindingId: currentAuthBinding.id,
				},
			},
			body: settings,
		});

		await refetch();
	};

	if (isLoadingProjects || isLoading) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<h2 className="text-3xl font-bold tracking-tight">Auth</h2>
					<div className="text-center py-8 text-muted-foreground">
						Loading...
					</div>
				</div>
			</div>
		);
	}

	if (projects.length === 0) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<h2 className="text-3xl font-bold tracking-tight">Auth</h2>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<KeyRound className="h-5 w-5" />
								No Projects
							</CardTitle>
							<CardDescription>
								Create a project to start using authentication.
							</CardDescription>
						</CardHeader>
					</Card>
				</div>
			</div>
		);
	}

	if (authBindings.length === 0) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<div className="flex items-center justify-between">
						<h2 className="text-3xl font-bold tracking-tight">Auth</h2>
						<div className="flex items-center gap-2">
							<span className="text-sm text-muted-foreground">Project:</span>
							<Select
								value={selectedProjectId ?? "all"}
								onValueChange={updateProjectQueryParam}
							>
								<SelectTrigger className="w-[200px]">
									<SelectValue placeholder="Select project" />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="all">All Projects</SelectItem>
									{projects.map((project) => (
										<SelectItem key={project.id} value={project.id}>
											{project.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					</div>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<KeyRound className="h-5 w-5" />
								No Auth Configured
							</CardTitle>
							<CardDescription>
								{selectedProjectId !== "all"
									? `The selected project does not have auth configured.`
									: "No projects in this organization have auth configured."}
							</CardDescription>
						</CardHeader>
						<CardContent>
							<p className="text-sm text-muted-foreground">
								Authentication is automatically enabled when you deploy a
								project with auth configured in your{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									ploy.yaml
								</code>{" "}
								file. For example:
							</p>
							<pre className="mt-3 rounded-md bg-muted p-3 text-sm font-mono">
								{`auth:
  binding: AUTH_DB`}
							</pre>
							<p className="mt-3 text-sm text-muted-foreground">
								This enables Ploy Auth for your project with user management,
								JWT tokens, and session handling.
							</p>
						</CardContent>
					</Card>
				</div>
			</div>
		);
	}

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Auth</h2>
					<div className="flex items-center gap-4">
						<div className="flex items-center gap-2">
							<span className="text-sm text-muted-foreground">Project:</span>
							<Select
								value={selectedProjectId ?? "all"}
								onValueChange={updateProjectQueryParam}
							>
								<SelectTrigger className="w-[200px]">
									<SelectValue placeholder="Select project" />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="all">All Projects</SelectItem>
									{projects.map((project) => (
										<SelectItem key={project.id} value={project.id}>
											{project.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
						{authBindings.length > 1 && (
							<div className="flex items-center gap-2">
								<span className="text-sm text-muted-foreground">
									Auth Config:
								</span>
								<Select
									value={currentAuthBinding?.id ?? ""}
									onValueChange={setSelectedAuthBindingId}
								>
									<SelectTrigger className="w-[200px]">
										<SelectValue placeholder="Select auth config" />
									</SelectTrigger>
									<SelectContent>
										{authBindings.map((binding) => (
											<SelectItem key={binding.id} value={binding.id}>
												{binding.projectName}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						)}
					</div>
				</div>

				{currentAuthBinding && (
					<div className="flex items-center gap-4 text-sm text-muted-foreground">
						<span>
							Project:{" "}
							<code className="font-mono">
								{currentAuthBinding.projectName}
							</code>
						</span>
						<span>
							Database:{" "}
							<code className="font-mono">
								{currentAuthBinding.databaseName}
							</code>
						</span>
						<span>
							Binding:{" "}
							<code className="font-mono">
								{currentAuthBinding.bindingName}
							</code>
						</span>
					</div>
				)}

				{currentAuthBinding && orgId && (
					<Tabs defaultValue="settings">
						<TabsList>
							<TabsTrigger value="settings">
								<Settings className="mr-2 h-4 w-4" />
								Settings
							</TabsTrigger>
							<TabsTrigger value="users">
								<Users className="mr-2 h-4 w-4" />
								Users
							</TabsTrigger>
						</TabsList>

						<TabsContent value="settings" className="mt-4">
							<Card>
								<CardHeader>
									<CardTitle>Auth Settings</CardTitle>
									<CardDescription>
										Configure authentication settings for this project.
									</CardDescription>
								</CardHeader>
								<CardContent>
									<AuthSettingsPanel
										authBinding={currentAuthBinding}
										onUpdate={handleUpdateSettings}
										isUpdating={updateMutation.isPending}
									/>
								</CardContent>
							</Card>
						</TabsContent>

						<TabsContent value="users" className="mt-4">
							<Card>
								<CardHeader>
									<CardTitle>User Management</CardTitle>
									<CardDescription>
										View and manage users for this project. Users are stored in
										the{" "}
										<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
											ploy_users
										</code>{" "}
										table in your database.
									</CardDescription>
								</CardHeader>
								<CardContent>
									<p className="text-sm text-muted-foreground">
										To view and manage users, use the{" "}
										<a
											href={`/dashboard/${orgId}/databases?db=${currentAuthBinding.databaseId}`}
											className="text-primary hover:underline"
										>
											Database
										</a>{" "}
										page to query the{" "}
										<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
											ploy_users
										</code>{" "}
										table directly.
									</p>
								</CardContent>
							</Card>
						</TabsContent>
					</Tabs>
				)}
			</div>
		</div>
	);
}
