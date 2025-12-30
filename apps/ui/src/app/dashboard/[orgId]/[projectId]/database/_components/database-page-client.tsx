"use client";

import { useState } from "react";

import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/lib/components/tabs";

import { SqlEditor } from "./sql-editor";
import { TableBrowser } from "./table-browser";

interface DatabasePageClientProps {
	projectId: string;
	organizationPlan: string;
}

export function DatabasePageClient({
	projectId,
	organizationPlan,
}: DatabasePageClientProps) {
	const [selectedTable, setSelectedTable] = useState<string | null>(null);

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Database</h2>
				</div>

				<Tabs defaultValue="query">
					<TabsList>
						<TabsTrigger value="query">SQL Editor</TabsTrigger>
						<TabsTrigger value="tables">Tables</TabsTrigger>
					</TabsList>

					<TabsContent value="query" className="mt-4">
						<SqlEditor
							projectId={projectId}
							organizationPlan={organizationPlan}
						/>
					</TabsContent>

					<TabsContent value="tables" className="mt-4">
						<TableBrowser
							projectId={projectId}
							selectedTable={selectedTable}
							onSelectTable={setSelectedTable}
						/>
					</TabsContent>
				</Tabs>
			</div>
		</div>
	);
}
