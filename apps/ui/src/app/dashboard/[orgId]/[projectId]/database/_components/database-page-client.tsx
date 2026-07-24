"use client";

import { useDatabaseQueryParams } from "@/hooks/use-database-query-params";

import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@meetploy/storybook";

import { BackupTab } from "./backup/backup-tab";
import { InsightsTab } from "./insights/insights-tab";
import { SettingsTab } from "./settings/settings-tab";
import { SqlEditor } from "./sql-editor";
import { TableBrowser } from "./table-browser";

interface DatabaseBinding {
	id: string;
	bindingName: string;
	databaseId: string;
	databaseName: string;
	region: string;
}

interface DatabasePageClientProps {
	orgId: string;
	projectId: string;
	organizationPlan: string;
	bindings: DatabaseBinding[];
}

export function DatabasePageClient({
	orgId,
	projectId,
	organizationPlan,
	bindings,
}: DatabasePageClientProps) {
	// Map bindings to use databaseId as the id for the hook
	const databases = bindings.map((b) => ({ ...b, id: b.databaseId }));

	const {
		activeTab,
		setActiveTab,
		selectedDatabaseId,
		setSelectedDatabaseId,
		selectedTable,
		setSelectedTable,
	} = useDatabaseQueryParams({ databases });

	const currentBinding = bindings.find(
		(b) => b.databaseId === selectedDatabaseId,
	);

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Database</h2>
					{bindings.length >= 1 && (
						<div className="flex items-center gap-2">
							<span className="text-sm text-muted-foreground">Database:</span>
							<Select
								value={selectedDatabaseId ?? ""}
								onValueChange={setSelectedDatabaseId}
							>
								<SelectTrigger className="w-[200px]">
									<SelectValue placeholder="Select database" />
								</SelectTrigger>
								<SelectContent>
									{bindings.map((binding) => (
										<SelectItem key={binding.id} value={binding.databaseId}>
											{binding.databaseName}
											<span className="ml-2 text-xs text-muted-foreground">
												({binding.bindingName})
											</span>
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					)}
				</div>

				{currentBinding && (
					<div className="flex items-center gap-4 text-sm text-muted-foreground">
						<span>Region: {currentBinding.region}</span>
					</div>
				)}

				<Tabs value={activeTab} onValueChange={setActiveTab}>
					<TabsList>
						<TabsTrigger value="insights">Insights</TabsTrigger>
						<TabsTrigger value="query">SQL Editor</TabsTrigger>
						<TabsTrigger value="tables">Tables</TabsTrigger>
						<TabsTrigger value="backups">Backups</TabsTrigger>
						<TabsTrigger value="settings">Settings</TabsTrigger>
					</TabsList>

					<TabsContent value="insights" className="mt-4">
						{currentBinding && (
							<InsightsTab
								orgId={orgId}
								databaseId={currentBinding.databaseId}
								organizationPlan={organizationPlan}
							/>
						)}
					</TabsContent>

					<TabsContent value="query" className="mt-4">
						{currentBinding && (
							<SqlEditor
								mode="project"
								projectId={projectId}
								bindingName={currentBinding.bindingName}
								organizationPlan={organizationPlan}
							/>
						)}
					</TabsContent>

					<TabsContent value="tables" className="mt-4">
						{currentBinding && (
							<TableBrowser
								mode="project"
								projectId={projectId}
								bindingName={currentBinding.bindingName}
								selectedTable={selectedTable}
								onSelectTable={setSelectedTable}
							/>
						)}
					</TabsContent>

					<TabsContent value="backups" className="mt-4">
						{currentBinding && (
							<BackupTab
								orgId={orgId}
								databaseId={currentBinding.databaseId}
								databaseName={currentBinding.databaseName}
								organizationPlan={organizationPlan}
							/>
						)}
					</TabsContent>

					<TabsContent value="settings" className="mt-4">
						{currentBinding && (
							<SettingsTab
								mode="project"
								projectId={projectId}
								bindingName={currentBinding.bindingName}
								databaseName={currentBinding.databaseName}
							/>
						)}
					</TabsContent>
				</Tabs>
			</div>
		</div>
	);
}
