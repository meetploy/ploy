import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ChevronLeft,
	ChevronRight,
	Info,
	Loader2,
	Play,
	RefreshCw,
	Settings,
	Table as TableIcon,
} from "lucide-react";
import { useCallback, useState } from "react";

import { AuthSchemaSidebar } from "@/components/auth-schema-sidebar";
import {
	executeAuthQuery,
	fetchAuthSettings,
	fetchAuthTableData,
	fetchAuthTables,
	fetchConfig,
	updateAuthSettings,
	type AuthSettings,
	type QueryResult,
} from "@/lib/api";

import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Input,
	Label,
	SqlResultsTable,
	Switch,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@meetploy/storybook";

function formatCellValue(value: unknown): string {
	if (value === null) {
		return "NULL";
	}
	if (value === undefined) {
		return "";
	}
	if (typeof value === "object") {
		return JSON.stringify(value);
	}
	return String(value);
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
	settings,
	onUpdate,
	isUpdating,
}: {
	settings: AuthSettings;
	onUpdate: (settings: Partial<AuthSettings>) => void;
	isUpdating: boolean;
}) {
	const [sessionTokenExpiry, setSessionTokenExpiry] = useState(
		settings.sessionTokenExpiry.toString(),
	);
	const [sessionUpdateAge, setSessionUpdateAge] = useState(
		settings.sessionUpdateAge.toString(),
	);
	const [sessionMaxLifetime, setSessionMaxLifetime] = useState(
		settings.sessionMaxLifetime?.toString() ?? "",
	);
	const [sessionCookieCacheMaxAge, setSessionCookieCacheMaxAge] = useState(
		settings.sessionCookieCacheMaxAge.toString(),
	);
	const [allowSignups, setAllowSignups] = useState(settings.allowSignups);
	const [requireEmailVerification, setRequireEmailVerification] = useState(
		settings.requireEmailVerification,
	);
	const [verificationLinkSignIn, setVerificationLinkSignIn] = useState(
		settings.verificationLinkSignIn,
	);
	const [requireName, setRequireName] = useState(settings.requireName);
	const [cookieDomain, setCookieDomain] = useState(settings.cookieDomain ?? "");

	const sessions = {
		sessionTokenExpiry: parseInt(sessionTokenExpiry, 10),
		sessionUpdateAge: parseInt(sessionUpdateAge, 10),
		sessionMaxLifetime:
			sessionMaxLifetime.trim() === ""
				? null
				: parseInt(sessionMaxLifetime, 10),
		sessionCookieCacheMaxAge: parseInt(sessionCookieCacheMaxAge, 10),
	};

	const handleSave = () => {
		onUpdate({
			...sessions,
			allowSignups,
			requireEmailVerification,
			verificationLinkSignIn,
			requireName,
			cookieDomain: cookieDomain.trim() || null,
		});
	};

	const hasChanges =
		sessions.sessionTokenExpiry !== settings.sessionTokenExpiry ||
		sessions.sessionUpdateAge !== settings.sessionUpdateAge ||
		sessions.sessionMaxLifetime !== settings.sessionMaxLifetime ||
		sessions.sessionCookieCacheMaxAge !== settings.sessionCookieCacheMaxAge ||
		allowSignups !== settings.allowSignups ||
		requireEmailVerification !== settings.requireEmailVerification ||
		verificationLinkSignIn !== settings.verificationLinkSignIn ||
		requireName !== settings.requireName ||
		(cookieDomain.trim() || null) !== settings.cookieDomain;

	return (
		<div className="space-y-6">
			<div className="space-y-2">
				<Label htmlFor="sessionTokenExpiry">
					Idle Session Lifetime (seconds)
				</Label>
				<Input
					id="sessionTokenExpiry"
					type="number"
					min={300}
					max={7776000}
					value={sessionTokenExpiry}
					onChange={(e) => setSessionTokenExpiry(e.target.value)}
				/>
				<p className="text-xs text-muted-foreground">
					Current: {formatDuration(parseInt(sessionTokenExpiry, 10) || 0)} (min:
					5 minutes, max: 90 days)
				</p>
			</div>

			<div className="space-y-2">
				<Label htmlFor="sessionUpdateAge">
					Session Refresh Interval (seconds)
				</Label>
				<Input
					id="sessionUpdateAge"
					type="number"
					min={0}
					value={sessionUpdateAge}
					onChange={(e) => setSessionUpdateAge(e.target.value)}
				/>
				<p className="text-xs text-muted-foreground">
					A used session is extended to the full expiry at most this often. 0
					disables renewal. Positive intervals must be shorter than the idle
					lifetime.
				</p>
			</div>

			<div className="space-y-2">
				<Label htmlFor="sessionMaxLifetime">
					Maximum Session Age (seconds)
				</Label>
				<Input
					id="sessionMaxLifetime"
					type="number"
					min={3600}
					max={34560000}
					placeholder="34560000 (400 days)"
					value={sessionMaxLifetime}
					onChange={(e) => setSessionMaxLifetime(e.target.value)}
				/>
				<p className="text-xs text-muted-foreground">
					Sessions end this long after sign-in, however active. Empty allows up
					to 400 days.
				</p>
			</div>

			<div className="space-y-2">
				<Label htmlFor="sessionCookieCacheMaxAge">
					Session Cookie Cache (seconds)
				</Label>
				<Input
					id="sessionCookieCacheMaxAge"
					type="number"
					min={0}
					max={600}
					value={sessionCookieCacheMaxAge}
					onChange={(e) => setSessionCookieCacheMaxAge(e.target.value)}
				/>
				<p className="text-xs text-muted-foreground">
					/me answers from a signed cookie for this long. Revocation can be
					delayed by this duration. 0 turns it off.
				</p>
			</div>

			<div className="space-y-2">
				<Label htmlFor="cookieDomain">Shared session domain</Label>
				<Input
					id="cookieDomain"
					placeholder="myapp.localhost"
					value={cookieDomain}
					onChange={(e) => setCookieDomain(e.target.value)}
				/>
				<p className="text-xs text-muted-foreground">
					Share one session across subdomains, e.g. app.myapp.localhost and
					api.myapp.localhost. Leave empty to keep sessions on one host.
				</p>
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
						<Label>Sign In Only in the Sign-up Browser</Label>
						<p className="text-sm text-muted-foreground">
							Elsewhere the verification link asks before it verifies the
							address and does not sign in
						</p>
					</div>
					<Switch
						checked={verificationLinkSignIn === "same_browser"}
						onCheckedChange={(checked) => {
							setVerificationLinkSignIn(
								checked ? "same_browser" : "any_browser",
							);
						}}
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

export function AuthDatabasePage() {
	const queryClient = useQueryClient();
	const [activeTab, setActiveTab] = useState("settings");
	const [query, setQuery] = useState("");
	const [result, setResult] = useState<QueryResult | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [selectedTable, setSelectedTable] = useState<string | null>(null);
	const [offset, setOffset] = useState(0);
	const limit = 50;

	// Fetch config to get auth binding name
	const configQuery = useQuery({
		queryKey: ["config"],
		queryFn: fetchConfig,
		staleTime: 60000,
	});

	const bindingName = configQuery.data?.auth?.binding || "AUTH";

	// Fetch auth settings
	const settingsQuery = useQuery({
		queryKey: ["auth-settings"],
		queryFn: fetchAuthSettings,
		staleTime: 0,
	});

	// Update settings mutation
	const updateSettingsMutation = useMutation({
		mutationFn: updateAuthSettings,
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: ["auth-settings"] });
		},
	});

	const handleUpdateSettings = (newSettings: Partial<AuthSettings>) => {
		updateSettingsMutation.mutate(newSettings);
	};

	// Insert text at cursor position
	const handleInsertText = useCallback((text: string) => {
		setQuery((prev) => prev + text);
	}, []);

	// Execute query mutation
	const executeMutation = useMutation({
		mutationFn: (sql: string) => executeAuthQuery(sql),
		onSuccess: (data) => {
			setResult(data);
			setError(null);
		},
		onError: (err) => {
			setError(err instanceof Error ? err.message : "Failed to execute query");
			setResult(null);
		},
	});

	const handleExecute = () => {
		if (!query.trim()) {
			return;
		}
		executeMutation.mutate(query);
	};

	// Tables list query
	const tablesQuery = useQuery({
		queryKey: ["auth-tables"],
		queryFn: fetchAuthTables,
		staleTime: 0,
		gcTime: 0,
	});

	// Table data query
	const tableDataQuery = useQuery({
		queryKey: ["auth-tableData", selectedTable, limit, offset],
		queryFn: () => fetchAuthTableData(selectedTable!, limit, offset),
		staleTime: 0,
		gcTime: 0,
		enabled: !!selectedTable,
	});

	const tables = tablesQuery.data?.tables || [];
	const tableData = tableDataQuery.data?.data || [];
	const columns = tableDataQuery.data?.columns || [];
	const total = tableDataQuery.data?.total || 0;

	const handleTableSelect = (tableName: string) => {
		setSelectedTable(tableName);
		setOffset(0);
	};

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<h2 className="text-3xl font-bold tracking-tight">
					Auth: {bindingName}
				</h2>

				<div className="flex items-start gap-3 rounded-lg border bg-muted/50 p-4">
					<Info className="h-5 w-5 mt-0.5 text-blue-500 shrink-0" />
					<div>
						<p className="font-medium">Ploy Auth Database</p>
						<p className="text-sm text-muted-foreground">
							This is the Ploy Auth database containing user accounts and
							refresh tokens. Password hashes are hidden for security. Only
							SELECT queries are allowed.
						</p>
					</div>
				</div>

				<Tabs value={activeTab} onValueChange={setActiveTab}>
					<TabsList>
						<TabsTrigger value="settings">
							<Settings className="mr-2 h-4 w-4" />
							Settings
						</TabsTrigger>
						<TabsTrigger value="query">SQL Editor</TabsTrigger>
						<TabsTrigger value="tables">Tables</TabsTrigger>
					</TabsList>

					<TabsContent value="settings" className="mt-4">
						<Card>
							<CardHeader>
								<CardTitle>Auth Settings</CardTitle>
								<CardDescription>
									Configure authentication settings for local development.
								</CardDescription>
							</CardHeader>
							<CardContent>
								{settingsQuery.isLoading ? (
									<div className="flex items-center justify-center py-8">
										<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
									</div>
								) : settingsQuery.data ? (
									<AuthSettingsPanel
										settings={settingsQuery.data}
										onUpdate={handleUpdateSettings}
										isUpdating={updateSettingsMutation.isPending}
									/>
								) : (
									<p className="text-muted-foreground">
										Failed to load settings
									</p>
								)}
							</CardContent>
						</Card>
					</TabsContent>

					<TabsContent value="query" className="mt-4">
						<div className="grid grid-cols-1 gap-0 lg:grid-cols-[1fr_280px]">
							<div className="space-y-4">
								<Card>
									<CardHeader>
										<CardTitle>SQL Query</CardTitle>
										<CardDescription>
											Execute read-only SELECT queries against auth tables
										</CardDescription>
									</CardHeader>
									<CardContent className="space-y-4">
										<textarea
											value={query}
											onChange={(e) => setQuery(e.target.value)}
											onKeyDown={(e) => {
												if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
													handleExecute();
												}
											}}
											placeholder="SELECT * FROM auth_users LIMIT 10;"
											className="w-full h-32 p-2 font-mono text-sm border rounded bg-background"
										/>
										<div className="flex items-center justify-between">
											<span className="text-xs text-muted-foreground">
												Press Cmd/Ctrl + Enter to execute (SELECT only)
											</span>
											<Button
												onClick={handleExecute}
												disabled={executeMutation.isPending || !query.trim()}
											>
												<Play className="mr-2 h-4 w-4" />
												{executeMutation.isPending ? "Executing..." : "Execute"}
											</Button>
										</div>
									</CardContent>
								</Card>

								{error && (
									<Card className="border-destructive/50">
										<CardContent className="pt-6">
											<p className="font-mono text-sm text-destructive">
												{error}
											</p>
										</CardContent>
									</Card>
								)}

								{result && (
									<SqlResultsTable
										results={result.results}
										meta={result.meta}
										error={result.error}
									/>
								)}
							</div>

							{/* Table Schema Sidebar */}
							<div className="hidden h-[500px] lg:block">
								<AuthSchemaSidebar onInsertText={handleInsertText} />
							</div>
						</div>
					</TabsContent>

					<TabsContent value="tables" className="mt-4">
						<div className="grid grid-cols-1 gap-4 md:grid-cols-4">
							{/* Table List */}
							<Card className="md:col-span-1">
								<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
									<CardTitle className="text-base">Tables</CardTitle>
									<Button
										variant="ghost"
										size="icon"
										onClick={() => tablesQuery.refetch()}
										className="h-8 w-8"
									>
										<RefreshCw className="h-4 w-4" />
									</Button>
								</CardHeader>
								<CardContent>
									{tablesQuery.isLoading ? (
										<p className="text-sm text-muted-foreground">Loading...</p>
									) : tables.length === 0 ? (
										<p className="text-sm text-muted-foreground">
											No tables found
										</p>
									) : (
										<div className="space-y-1">
											{tables.map((table) => (
												<button
													key={table.name}
													onClick={() => handleTableSelect(table.name)}
													className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-muted ${
														selectedTable === table.name
															? "bg-muted font-medium"
															: ""
													}`}
												>
													<TableIcon className="h-4 w-4 shrink-0" />
													<span className="truncate">{table.name}</span>
												</button>
											))}
										</div>
									)}
								</CardContent>
							</Card>

							{/* Table Data */}
							<Card className="md:col-span-3">
								<CardHeader>
									<CardTitle>
										{selectedTable ? selectedTable : "Select a Table"}
									</CardTitle>
									{selectedTable && (
										<CardDescription>{total} total rows</CardDescription>
									)}
								</CardHeader>
								<CardContent>
									{!selectedTable ? (
										<p className="py-8 text-center text-muted-foreground">
											Select a table from the list to view its data
										</p>
									) : tableDataQuery.isLoading ? (
										<div className="flex items-center justify-center py-8">
											<Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
										</div>
									) : tableData.length === 0 ? (
										<p className="py-8 text-center text-muted-foreground">
											No data in this table
										</p>
									) : (
										<div className="space-y-4">
											<div className="overflow-x-auto rounded-md border">
												<Table>
													<TableHeader>
														<TableRow>
															{columns.map((col) => (
																<TableHead key={col} className="font-mono">
																	{col}
																</TableHead>
															))}
														</TableRow>
													</TableHeader>
													<TableBody>
														{tableData.map((row, idx) => (
															<TableRow key={idx}>
																{columns.map((col) => (
																	<TableCell
																		key={col}
																		className="font-mono text-sm"
																	>
																		{formatCellValue(row[col])}
																	</TableCell>
																))}
															</TableRow>
														))}
													</TableBody>
												</Table>
											</div>

											{/* Pagination */}
											<div className="flex items-center justify-between">
												<span className="text-sm text-muted-foreground">
													Showing {offset + 1} -{" "}
													{Math.min(offset + limit, total)} of {total}
												</span>
												<div className="flex gap-2">
													<Button
														variant="outline"
														size="sm"
														disabled={offset === 0}
														onClick={() =>
															setOffset(Math.max(0, offset - limit))
														}
													>
														<ChevronLeft className="mr-1 h-4 w-4" />
														Previous
													</Button>
													<Button
														variant="outline"
														size="sm"
														disabled={offset + limit >= total}
														onClick={() => setOffset(offset + limit)}
													>
														Next
														<ChevronRight className="ml-1 h-4 w-4" />
													</Button>
												</div>
											</div>
										</div>
									)}
								</CardContent>
							</Card>
						</div>
					</TabsContent>
				</Tabs>
			</div>
		</div>
	);
}
