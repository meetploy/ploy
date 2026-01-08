"use client";

import { useState } from "react";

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

import { BackupTab } from "./backup/backup-tab";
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
	const [selectedTable, setSelectedTable] = useState<string | null>(null);
	const [selectedBinding, setSelectedBinding] = useState<string>(
		bindings[0]?.bindingName || "",
	);

	const currentBinding = bindings.find(
		(b) => b.bindingName === selectedBinding,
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
								value={selectedBinding}
								onValueChange={setSelectedBinding}
							>
								<SelectTrigger className="w-[200px]">
									<SelectValue placeholder="Select database" />
								</SelectTrigger>
								<SelectContent>
									{bindings.map((binding) => (
										<SelectItem key={binding.id} value={binding.bindingName}>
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

				<Tabs defaultValue="query">
					<TabsList>
						<TabsTrigger value="query">SQL Editor</TabsTrigger>
						<TabsTrigger value="tables">Tables</TabsTrigger>
						<TabsTrigger value="backups">Backups</TabsTrigger>
					</TabsList>

					<TabsContent value="query" className="mt-4">
						<SqlEditor
							mode="project"
							projectId={projectId}
							bindingName={selectedBinding}
							organizationPlan={organizationPlan}
						/>
					</TabsContent>

					<TabsContent value="tables" className="mt-4">
						<TableBrowser
							mode="project"
							projectId={projectId}
							bindingName={selectedBinding}
							selectedTable={selectedTable}
							onSelectTable={setSelectedTable}
						/>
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
				</Tabs>
			</div>
		</div>
	);
}
