"use client";

import { Database } from "lucide-react";
import { useState } from "react";

import { SqlEditor } from "@/app/dashboard/[orgId]/[projectId]/database/_components/sql-editor";
import { TableBrowser } from "@/app/dashboard/[orgId]/[projectId]/database/_components/table-browser";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/lib/components/select";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/lib/components/tabs";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

interface DatabaseInfo {
	id: string;
	name: string;
	region: string;
	createdAt: string;
	updatedAt: string;
}

export default function OrganizationDatabases() {
	const { selectedOrganization } = useDashboardContext();
	const api = useApi();

	const [selectedDatabaseId, setSelectedDatabaseId] = useState<string | null>(
		null,
	);
	const [selectedTable, setSelectedTable] = useState<string | null>(null);

	const { data, isLoading } = api.useQuery(
		"get",
		"/orgs/{id}/databases",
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

	const databases = (data?.databases as DatabaseInfo[]) || [];
	const currentDatabase = databases.find((db) => db.id === selectedDatabaseId);

	// Auto-select first database when data loads
	if (databases.length > 0 && !selectedDatabaseId) {
		setSelectedDatabaseId(databases[0].id);
	}

	if (isLoading) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<h2 className="text-3xl font-bold tracking-tight">Databases</h2>
					<div className="text-center py-8 text-muted-foreground">
						Loading databases...
					</div>
				</div>
			</div>
		);
	}

	if (databases.length === 0) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<h2 className="text-3xl font-bold tracking-tight">Databases</h2>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<Database className="h-5 w-5" />
								No Databases
							</CardTitle>
							<CardDescription>
								Your organization does not have any databases yet.
							</CardDescription>
						</CardHeader>
						<CardContent>
							<p className="text-sm text-muted-foreground">
								Databases are automatically created when you deploy a project
								with database bindings configured in your{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									ploy.yaml
								</code>{" "}
								file. For example:
							</p>
							<pre className="mt-3 rounded-md bg-muted p-3 text-sm font-mono">
								{`db:
  DB: default
  USERS_DB: users`}
							</pre>
							<p className="mt-3 text-sm text-muted-foreground">
								This creates two databases:{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									default
								</code>{" "}
								and{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									users
								</code>
								. They can be accessed from your deployed code via{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									env.DB
								</code>{" "}
								and{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									env.USERS_DB
								</code>
								.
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
					<h2 className="text-3xl font-bold tracking-tight">Databases</h2>
					{databases.length > 1 && (
						<div className="flex items-center gap-2">
							<span className="text-sm text-muted-foreground">Database:</span>
							<Select
								value={selectedDatabaseId || ""}
								onValueChange={setSelectedDatabaseId}
							>
								<SelectTrigger className="w-[200px]">
									<SelectValue placeholder="Select database" />
								</SelectTrigger>
								<SelectContent>
									{databases.map((db) => (
										<SelectItem key={db.id} value={db.id}>
											{db.name}
											<span className="ml-2 text-xs text-muted-foreground">
												({db.region})
											</span>
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					)}
				</div>

				{currentDatabase && (
					<div className="flex items-center gap-4 text-sm text-muted-foreground">
						<span>
							Database:{" "}
							<code className="font-mono">{currentDatabase.name}</code>
						</span>
						<span>Region: {currentDatabase.region}</span>
					</div>
				)}

				{selectedDatabaseId && selectedOrganization && (
					<Tabs defaultValue="query">
						<TabsList>
							<TabsTrigger value="query">SQL Editor</TabsTrigger>
							<TabsTrigger value="tables">Tables</TabsTrigger>
						</TabsList>

						<TabsContent value="query" className="mt-4">
							<SqlEditor
								mode="org"
								orgId={selectedOrganization.id}
								databaseId={selectedDatabaseId}
								organizationPlan={selectedOrganization.plan || "free"}
							/>
						</TabsContent>

						<TabsContent value="tables" className="mt-4">
							<TableBrowser
								mode="org"
								orgId={selectedOrganization.id}
								databaseId={selectedDatabaseId}
								selectedTable={selectedTable}
								onSelectTable={setSelectedTable}
							/>
						</TabsContent>
					</Tabs>
				)}
			</div>
		</div>
	);
}
