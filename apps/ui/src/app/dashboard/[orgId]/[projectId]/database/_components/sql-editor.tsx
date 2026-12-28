"use client";

import { Loader2, Play, Sparkles } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";

import { useAnalytics } from "@/lib/analytics";
import { useApi } from "@/lib/fetch-client";

import { isPaidPlan } from "@meetploy/shared";
import {
	Button,
	Checkbox,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
	GlassContainer,
	SqlResultsTable,
	Textarea,
} from "@meetploy/storybook";
import {
	SqlCodeMirror,
	type TableSchema,
} from "@meetploy/storybook/sql-codemirror";

import { TableSchemaSidebar } from "./table-schema-sidebar";

interface ProjectSqlEditorProps {
	mode: "project";
	projectId: string;
	bindingName: string;
	organizationPlan: string;
}

interface OrgSqlEditorProps {
	mode: "org";
	orgId: string;
	databaseId: string;
	organizationPlan: string;
}

type SqlEditorProps = ProjectSqlEditorProps | OrgSqlEditorProps;

interface QueryResult {
	results: Record<string, unknown>[];
	success: boolean;
	meta: {
		duration: number;
		rows_read: number;
		rows_written: number;
	};
	error?: string;
}

export function SqlEditor(props: SqlEditorProps) {
	const [query, setQuery] = useState("");
	const [results, setResults] = useState<QueryResult[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [multiStatements, setMultiStatements] = useState(false);
	const editorRef = useRef<
		HTMLDivElement & { insertText?: (text: string) => void }
	>(null);

	// AI generation state
	const [aiDialogOpen, setAiDialogOpen] = useState(false);
	const [aiPrompt, setAiPrompt] = useState("");

	const api = useApi();
	const { capture } = useAnalytics();

	// Fetch schema for autocomplete
	const projectSchemaQuery = api.useQuery(
		"get",
		"/projects/{id}/db/{bindingName}/schema",
		{
			params: {
				path: {
					id: props.mode === "project" ? props.projectId : "",
					bindingName: props.mode === "project" ? props.bindingName : "",
				},
			},
		},
		{
			enabled: props.mode === "project",
			staleTime: 30000,
		},
	);

	const orgSchemaQuery = api.useQuery(
		"get",
		"/orgs/org/{orgId}/db/{databaseId}/schema",
		{
			params: {
				path: {
					orgId: props.mode === "org" ? props.orgId : "",
					databaseId: props.mode === "org" ? props.databaseId : "",
				},
			},
		},
		{
			enabled: props.mode === "org",
			staleTime: 30000,
		},
	);

	const schemaQuery =
		props.mode === "project" ? projectSchemaQuery : orgSchemaQuery;
	const schema = (schemaQuery.data?.tables as TableSchema[] | undefined) ?? [];

	// Insert text at cursor position via CodeMirror
	const handleInsertText = useCallback((text: string) => {
		if (editorRef.current?.insertText) {
			editorRef.current.insertText(text);
		} else {
			setQuery((prev) => prev + text);
		}
	}, []);

	// Project-level mutations
	const projectExecuteMutation = api.useMutation(
		"post",
		"/projects/{id}/db/{bindingName}/query",
	);
	const projectGenerateMutation = api.useMutation(
		"post",
		"/projects/{id}/db/{bindingName}/generate-query",
	);

	// Org-level mutations
	const orgExecuteMutation = api.useMutation(
		"post",
		"/orgs/org/{orgId}/db/{databaseId}/query",
	);
	const orgGenerateMutation = api.useMutation(
		"post",
		"/orgs/org/{orgId}/db/{databaseId}/generate-query",
	);

	const isProjectMode = props.mode === "project";
	const executeMutation = isProjectMode
		? projectExecuteMutation
		: orgExecuteMutation;
	const generateMutation = isProjectMode
		? projectGenerateMutation
		: orgGenerateMutation;

	const handleExecute = async () => {
		if (!query.trim()) {
			return;
		}

		setError(null);
		setResults(null);

		try {
			let response;
			if (props.mode === "project") {
				response = await projectExecuteMutation.mutateAsync({
					params: {
						path: { id: props.projectId, bindingName: props.bindingName },
					},
					body: { query, multiple: multiStatements },
				});
			} else {
				response = await orgExecuteMutation.mutateAsync({
					params: {
						path: { orgId: props.orgId, databaseId: props.databaseId },
					},
					body: { query, multiple: multiStatements },
				});
			}

			capture("database_query_executed", {
				project_id: props.mode === "project" ? props.projectId : props.orgId,
				is_read_only: /^\s*(select|with|explain|pragma)\b/i.test(query.trim()),
			});

			setResults(
				Array.isArray(response)
					? (response as QueryResult[])
					: [response as QueryResult],
			);
		} catch (err) {
			// API errors arrive as the parsed `{ message }` body, not an Error;
			// show it so a refused write says why.
			const message = (err as { message?: unknown } | null)?.message;
			setError(
				typeof message === "string" && message.length > 0
					? message
					: "Failed to execute query",
			);
		}
	};

	const handleGenerateQuery = async () => {
		if (!aiPrompt.trim()) {
			return;
		}

		try {
			let response;
			if (props.mode === "project") {
				response = await projectGenerateMutation.mutateAsync({
					params: {
						path: { id: props.projectId, bindingName: props.bindingName },
					},
					body: { prompt: aiPrompt },
				});
			} else {
				response = await orgGenerateMutation.mutateAsync({
					params: {
						path: { orgId: props.orgId, databaseId: props.databaseId },
					},
					body: { prompt: aiPrompt },
				});
			}

			// Set the generated query in the editor
			setQuery(response.query);
			setAiDialogOpen(false);
			setAiPrompt("");

			if (response.explanation) {
				toast.info(response.explanation);
			} else {
				toast.success("Query generated! Review and execute when ready.");
			}
		} catch (err: unknown) {
			const error = err as { status?: number; message?: string };
			if (error?.status === 403) {
				toast.error("Pro plan required to use AI query generation");
			} else {
				toast.error(error?.message ?? "Failed to generate query");
			}
		}
	};

	const handleAiKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
		if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
			e.preventDefault();
			void handleGenerateQuery();
		}
	};

	const isPro = isPaidPlan(props.organizationPlan);
	// AI generation available in both modes now
	const showAiButton = true;

	const sidebarProps =
		props.mode === "project"
			? {
					mode: "project" as const,
					projectId: props.projectId,
					bindingName: props.bindingName,
					onInsertText: handleInsertText,
				}
			: {
					mode: "org" as const,
					orgId: props.orgId,
					databaseId: props.databaseId,
					onInsertText: handleInsertText,
				};

	return (
		<div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_280px]">
			<div className="space-y-4">
				<GlassContainer
					className="flex flex-col min-h-[400px]"
					rounded="2xl"
					shadow="lg"
				>
					{/* Editor Header */}
					<div className="flex items-center justify-between p-4 border-b dark:border-white/[0.08] border-gray-200">
						<div>
							<div className="flex items-center gap-2">
								<h2 className="text-base font-semibold dark:text-white text-gray-900">
									SQL Query
								</h2>
							</div>
							<p className="text-xs dark:text-gray-500 text-gray-500 mt-0.5">
								Execute SQL queries against your database
							</p>
						</div>

						{showAiButton && (
							<Dialog open={aiDialogOpen} onOpenChange={setAiDialogOpen}>
								<DialogTrigger
									render={
										<button
											disabled={!isPro}
											className="flex items-center gap-2 px-3 py-1.5 rounded-lg dark:bg-white/[0.06] bg-black/[0.04] dark:hover:bg-white/[0.1] hover:bg-black/[0.08] border dark:border-white/[0.08] border-black/[0.05] text-xs font-medium dark:text-gray-200 text-gray-700 transition-all duration-200 disabled:opacity-50 disabled:cursor-not-allowed"
										/>
									}
								>
									<Sparkles size={14} className="text-purple-400" />
									Generate with AI
									{!isPro && (
										<span className="text-xs dark:text-gray-500 text-gray-400">
											(Pro)
										</span>
									)}
								</DialogTrigger>
								<DialogContent className="sm:max-w-[500px]">
									<DialogHeader>
										<DialogTitle>Generate SQL Query</DialogTitle>
										<DialogDescription>
											Describe what you want to query in natural language. The
											AI will generate a SQL query based on your database
											schema.
										</DialogDescription>
									</DialogHeader>
									<div className="py-4">
										<Textarea
											value={aiPrompt}
											onChange={(e) => {
												setAiPrompt(e.target.value);
											}}
											onKeyDown={handleAiKeyDown}
											placeholder="e.g., Show me the top 10 users by order count, including their email and total orders"
											className="min-h-[100px]"
										/>
										<p className="mt-2 text-xs text-muted-foreground">
											Press Cmd/Ctrl + Enter to generate
										</p>
									</div>
									<DialogFooter>
										<Button
											variant="outline"
											onClick={() => {
												setAiDialogOpen(false);
											}}
										>
											Cancel
										</Button>
										<Button
											onClick={() => void handleGenerateQuery()}
											disabled={generateMutation.isPending || !aiPrompt.trim()}
										>
											{generateMutation.isPending ? (
												<>
													<Loader2 className="mr-2 h-4 w-4 animate-spin" />
													Generating...
												</>
											) : (
												<>
													<Sparkles className="mr-2 h-4 w-4" />
													Generate Query
												</>
											)}
										</Button>
									</DialogFooter>
								</DialogContent>
							</Dialog>
						)}
					</div>

					{/* Editor Area */}
					<div className="flex-1 p-4 flex flex-col">
						<div
							ref={editorRef}
							className="flex-1 relative rounded-xl overflow-hidden dark:bg-[#0f0f0f] bg-gray-50 border dark:border-white/[0.08] border-gray-200"
						>
							<SqlCodeMirror
								value={query}
								onChange={setQuery}
								onExecute={handleExecute}
								schema={schema}
								placeholder="SELECT * FROM users LIMIT 10;"
							/>
						</div>

						{/* Footer Actions */}
						<div className="flex items-center justify-between mt-4">
							<span className="text-xs dark:text-gray-600 text-gray-500">
								Press Cmd/Ctrl + Enter to execute
							</span>

							<div className="flex items-center gap-4">
								<label className="flex items-center gap-2 cursor-pointer text-xs dark:text-gray-400 text-gray-600 select-none">
									<Checkbox
										checked={multiStatements}
										onCheckedChange={(checked) => {
											setMultiStatements(checked);
										}}
									/>
									Multiple statements
								</label>

								<button
									onClick={() => void handleExecute()}
									disabled={executeMutation.isPending || !query.trim()}
									className="flex items-center gap-2 px-4 py-2 rounded-lg bg-white text-black hover:bg-gray-100 font-medium text-sm shadow-lg shadow-white/10 transition-all duration-200 disabled:opacity-50 disabled:cursor-not-allowed dark:bg-white dark:text-black"
								>
									<Play size={14} fill="currentColor" />
									{executeMutation.isPending ? "Executing..." : "Execute"}
								</button>
							</div>
						</div>
					</div>
				</GlassContainer>

				{error && (
					<GlassContainer
						rounded="2xl"
						shadow="lg"
						className="p-4 border-destructive/50"
					>
						<p className="font-mono text-sm text-destructive">{error}</p>
					</GlassContainer>
				)}

				{results?.map((result, index) => (
					<SqlResultsTable
						key={index}
						title={results.length > 1 ? `Statement ${index + 1}` : undefined}
						results={result.results}
						meta={result.meta}
						error={result.error}
					/>
				))}
			</div>

			{/* Table Schema Sidebar */}
			<div className="hidden h-full min-h-[400px] lg:block">
				<TableSchemaSidebar {...sidebarProps} />
			</div>
		</div>
	);
}
