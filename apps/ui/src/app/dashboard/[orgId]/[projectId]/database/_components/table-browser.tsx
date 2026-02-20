"use client";

import { useState } from "react";

import { useApi } from "@/lib/fetch-client";

import { GlassContainer, SqlResultsTable } from "@meetploy/storybook";

import { TableSchemaSidebar } from "./table-schema-sidebar";

interface ProjectTableBrowserProps {
	mode: "project";
	projectId: string;
	bindingName: string;
	selectedTable: string | null;
	onSelectTable: (table: string | null) => void;
}

interface OrgTableBrowserProps {
	mode: "org";
	orgId: string;
	databaseId: string;
	selectedTable: string | null;
	onSelectTable: (table: string | null) => void;
}

type TableBrowserProps = ProjectTableBrowserProps | OrgTableBrowserProps;

export function TableBrowser(props: TableBrowserProps) {
	const { selectedTable, onSelectTable } = props;
	const [offset, setOffset] = useState(0);
	const limit = 10;

	const api = useApi();

	// Table data queries only - TableSchemaSidebar handles table list
	const projectTableDataQuery = api.useQuery(
		"get",
		"/projects/{id}/db/{bindingName}/tables/{tableName}",
		{
			params: {
				path: {
					id: props.mode === "project" ? props.projectId : "",
					bindingName: props.mode === "project" ? props.bindingName : "",
					tableName: selectedTable ?? "",
				},
				query: { limit: String(limit), offset: String(offset) },
			},
		},
		{
			enabled: props.mode === "project" && !!selectedTable,
			staleTime: 0,
			gcTime: 0,
		},
	);

	const orgTableDataQuery = api.useQuery(
		"get",
		"/orgs/org/{orgId}/db/{databaseId}/tables/{tableName}",
		{
			params: {
				path: {
					orgId: props.mode === "org" ? props.orgId : "",
					databaseId: props.mode === "org" ? props.databaseId : "",
					tableName: selectedTable ?? "",
				},
				query: { limit: String(limit), offset: String(offset) },
			},
		},
		{
			enabled: props.mode === "org" && !!selectedTable,
			staleTime: 0,
			gcTime: 0,
		},
	);

	const tableDataQuery =
		props.mode === "project" ? projectTableDataQuery : orgTableDataQuery;

	const tableData = tableDataQuery.data;
	const dataLoading = tableDataQuery.isLoading;

	const handleTableSelect = (tableName: string) => {
		onSelectTable(tableName);
		setOffset(0);
	};

	const data = tableData?.data ?? [];
	const columns = tableData?.columns ?? [];
	const total = tableData?.total ?? 0;

	// Convert API response to SqlResultsTable format
	const results = data.map((row) => {
		const result: Record<string, unknown> = {};
		columns.forEach((col) => {
			result[col] = row[col as keyof typeof row];
		});
		return result;
	});

	const sidebarProps =
		props.mode === "project"
			? {
					mode: "project" as const,
					projectId: props.projectId,
					bindingName: props.bindingName,
					onSelectTable: handleTableSelect,
					selectedTable,
					singleExpandMode: true,
				}
			: {
					mode: "org" as const,
					orgId: props.orgId,
					databaseId: props.databaseId,
					onSelectTable: handleTableSelect,
					selectedTable,
					singleExpandMode: true,
				};

	return (
		<div className="grid grid-cols-1 gap-6 lg:grid-cols-[280px_1fr]">
			{/* Table List - using TableSchemaSidebar */}
			<div className="h-[500px]">
				<TableSchemaSidebar {...sidebarProps} />
			</div>

			{/* Table Data */}
			{!selectedTable ? (
				<GlassContainer rounded="2xl" shadow="lg" className="flex flex-col">
					<div className="p-4 border-b dark:border-white/[0.08] border-gray-200">
						<h2 className="text-base font-semibold dark:text-white text-gray-900">
							Select a Table
						</h2>
					</div>
					<div className="flex-1 p-4">
						<p className="py-8 text-center dark:text-gray-500 text-gray-500">
							Select a table from the list to view its data
						</p>
					</div>
				</GlassContainer>
			) : dataLoading ? (
				<GlassContainer rounded="2xl" shadow="lg" className="flex flex-col">
					<div className="p-4 border-b dark:border-white/[0.08] border-gray-200">
						<h2 className="text-base font-semibold dark:text-white text-gray-900">
							{selectedTable}
						</h2>
					</div>
					<div className="flex-1 p-4">
						<p className="py-8 text-center dark:text-gray-500 text-gray-500">
							Loading...
						</p>
					</div>
				</GlassContainer>
			) : (
				<SqlResultsTable
					results={results}
					title={selectedTable}
					pageSize={limit}
					meta={
						total > 0
							? {
									duration: 0,
									rows_read: total,
									rows_written: 0,
								}
							: undefined
					}
					serverPagination={{
						total,
						offset,
						limit,
						onPageChange: setOffset,
					}}
				/>
			)}
		</div>
	);
}
