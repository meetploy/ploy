"use client";

import { Trash2, Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";

import { CreateDeploymentDialog } from "@/components/dashboard/create-deployment-dialog";
import { useAnalytics } from "@/lib/analytics";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import { canManageOrganization } from "@meetploy/shared";
import {
	Button,
	Checkbox,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Input,
	Label,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
	Tag,
	Textarea,
} from "@meetploy/storybook";

interface EnvironmentVariable {
	id: string;
	createdAt: string;
	updatedAt: string;
	projectId: string;
	key: string;
	value?: string;
	kind: "secret" | "plaintext";
}

interface EnvironmentVariablesSettingsProps {
	projectId: string;
	initialVariables: EnvironmentVariable[];
}

export function EnvironmentVariablesSettings({
	projectId,
	initialVariables,
}: EnvironmentVariablesSettingsProps) {
	const [variables, setVariables] =
		useState<EnvironmentVariable[]>(initialVariables);
	const [isDialogOpen, setIsDialogOpen] = useState(false);
	const [editingVariable, setEditingVariable] =
		useState<EnvironmentVariable | null>(null);
	const [newKey, setNewKey] = useState("");
	const [newValue, setNewValue] = useState("");
	const [newKind, setNewKind] = useState<"secret" | "plaintext">("secret");
	const [bulkPasteValue, setBulkPasteValue] = useState("");
	const [isCreateDeploymentOpen, setIsCreateDeploymentOpen] = useState(false);

	const api = useApi();
	const router = useRouter();
	const { capture } = useAnalytics();
	const { selectedOrganization } = useDashboardContext();
	const canManageVariables = canManageOrganization(
		selectedOrganization?.userRole,
	);
	const createVariableMutation = api.useMutation(
		"post",
		"/environment-variables/{projectId}",
	);
	const updateVariableMutation = api.useMutation(
		"patch",
		"/environment-variables/{projectId}/{variableId}",
	);
	const deleteVariableMutation = api.useMutation(
		"delete",
		"/environment-variables/{projectId}/{variableId}",
	);

	const notifyRedeployRequired = (message: string) => {
		toast.success(message, {
			description:
				"Environment variable changes only apply to new deployments. Deploy again to pick them up.",
			duration: 10000,
			action: {
				label: "Deploy Now",
				onClick: () => {
					setIsCreateDeploymentOpen(true);
				},
			},
			cancel: {
				label: "Dismiss",
				onClick: () => undefined,
			},
		});
	};

	const validateKey = (key: string): boolean => {
		if (!key.trim()) {
			toast.error("Key cannot be empty");
			return false;
		}

		if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) {
			toast.error(
				"Key must start with uppercase letter or underscore and contain only uppercase letters, numbers, and underscores",
			);
			return false;
		}

		return true;
	};

	const handleOpenDialog = (variable?: EnvironmentVariable) => {
		if (variable) {
			setEditingVariable(variable);
			setNewKey(variable.key);
			setNewValue("");
			setNewKind(variable.kind);
		} else {
			setEditingVariable(null);
			setNewKey("");
			setNewValue("");
			setNewKind("secret");
		}
		setBulkPasteValue("");
		setIsDialogOpen(true);
	};

	const handleCloseDialog = () => {
		setIsDialogOpen(false);
		setEditingVariable(null);
		setNewKey("");
		setNewValue("");
		setNewKind("secret");
		setBulkPasteValue("");
	};

	const parseBulkEnvVars = (
		text: string,
	): Array<{ key: string; value: string }> => {
		const lines = text.split("\n");
		const parsed: Array<{ key: string; value: string }> = [];

		for (const line of lines) {
			const trimmedLine = line.trim();
			if (!trimmedLine || trimmedLine.startsWith("#")) {
				continue;
			}

			const equalIndex = trimmedLine.indexOf("=");
			if (equalIndex === -1) {
				continue;
			}

			const key = trimmedLine.substring(0, equalIndex).trim();
			const value = trimmedLine.substring(equalIndex + 1).trim();

			if (key && value) {
				parsed.push({ key, value });
			}
		}

		return parsed;
	};

	const handleBulkPaste = async () => {
		if (!bulkPasteValue.trim()) {
			toast.error("Please paste environment variables");
			return;
		}

		const parsedVars = parseBulkEnvVars(bulkPasteValue);

		if (parsedVars.length === 0) {
			toast.error("No valid environment variables found");
			return;
		}

		let successCount = 0;
		let failCount = 0;

		for (const { key, value } of parsedVars) {
			if (!validateKey(key)) {
				failCount++;
				continue;
			}

			try {
				const response = await createVariableMutation.mutateAsync({
					params: {
						path: {
							projectId,
						},
					},
					body: {
						key,
						value,
						kind: newKind,
					},
				});

				const newVariable = response.variable;
				if (newVariable) {
					setVariables((prev) => [...prev, newVariable]);
					successCount++;
				}
			} catch (error) {
				console.error(`Failed to create ${key}:`, error);
				failCount++;
			}
		}

		if (successCount > 0) {
			notifyRedeployRequired(`Added ${successCount} environment variable(s)`);
		}
		if (failCount > 0) {
			toast.error(`Failed to add ${failCount} environment variable(s)`);
		}

		if (successCount > 0) {
			handleCloseDialog();
		}
	};

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();

		if (!validateKey(newKey)) {
			return;
		}

		if (!newValue.trim() && !editingVariable) {
			toast.error("Value cannot be empty");
			return;
		}

		// Prevent changing a secret to plaintext
		if (
			editingVariable &&
			editingVariable.kind === "secret" &&
			newKind === "plaintext"
		) {
			toast.error(
				"Cannot change a secret to plaintext. Delete and recreate instead.",
			);
			return;
		}

		try {
			if (editingVariable) {
				const updateData: any = {
					key: newKey,
					kind: newKind,
				};

				if (newValue.trim()) {
					updateData.value = newValue;
				}

				const response = await updateVariableMutation.mutateAsync({
					params: {
						path: {
							projectId,
							variableId: editingVariable.id,
						},
					},
					body: updateData,
				});

				const updatedVariable = response.variable;
				if (updatedVariable) {
					capture("environment_variable_updated", { project_id: projectId });
					setVariables(
						variables.map((v) =>
							v.id === editingVariable.id ? updatedVariable : v,
						),
					);
					notifyRedeployRequired("Environment variable updated successfully");
				}
			} else {
				const response = await createVariableMutation.mutateAsync({
					params: {
						path: {
							projectId,
						},
					},
					body: {
						key: newKey,
						value: newValue,
						kind: newKind,
					},
				});

				const newVariable = response.variable;
				if (newVariable) {
					capture("environment_variable_created", {
						project_id: projectId,
						is_secret: newKind === "secret",
					});
					setVariables([...variables, newVariable]);
					notifyRedeployRequired("Environment variable added successfully");
				}
			}

			handleCloseDialog();
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: editingVariable
						? "Failed to update environment variable"
						: "Failed to add environment variable",
			);
		}
	};

	const handleDeleteVariable = async (variableId: string) => {
		if (
			!confirm("Are you sure you want to delete this environment variable?")
		) {
			return;
		}

		try {
			await deleteVariableMutation.mutateAsync({
				params: {
					path: {
						projectId,
						variableId,
					},
				},
			});

			capture("environment_variable_deleted", { project_id: projectId });
			setVariables(variables.filter((v) => v.id !== variableId));
			notifyRedeployRequired("Environment variable deleted successfully");
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: "Failed to delete environment variable",
			);
		}
	};

	const renderVariablesList = () => {
		if (variables.length === 0) {
			return (
				<p className="text-muted-foreground text-sm">
					No environment variables configured
				</p>
			);
		}

		return (
			<div className="space-y-2">
				{variables.map((variable) => {
					return (
						<div
							key={variable.id}
							className="flex items-center justify-between rounded-md border p-3"
						>
							<div className="flex-1 space-y-1">
								<div className="flex items-center gap-2">
									<code className="text-sm font-mono">{variable.key}</code>
									<Tag
										variant={variable.kind === "secret" ? "purple" : "default"}
									>
										{variable.kind}
									</Tag>
								</div>
								<div className="flex items-center gap-2">
									{variable.kind === "secret" ? (
										variable.value ? (
											<code className="text-sm font-mono text-muted-foreground">
												{variable.value}
											</code>
										) : (
											<span className="text-xs text-muted-foreground">
												Secret hidden (set)
											</span>
										)
									) : (
										<code className="text-sm font-mono text-muted-foreground">
											{variable.value}
										</code>
									)}
								</div>
							</div>
							{canManageVariables && (
								<div className="flex items-center gap-2">
									<Button
										variant="outline"
										size="sm"
										onClick={() => {
											handleOpenDialog(variable);
										}}
									>
										Edit
									</Button>
									<Button
										variant="ghost"
										size="sm"
										onClick={() => handleDeleteVariable(variable.id)}
									>
										<Trash2 className="h-4 w-4" />
									</Button>
								</div>
							)}
						</div>
					);
				})}
			</div>
		);
	};

	return (
		<div className="space-y-6">
			<CreateDeploymentDialog
				isOpen={isCreateDeploymentOpen}
				setIsOpen={setIsCreateDeploymentOpen}
				projectId={projectId}
				onDeploymentCreated={() => {
					if (selectedOrganization) {
						router.push(
							`/dashboard/${selectedOrganization.id}/${projectId}/deployments`,
						);
					}
				}}
			/>
			{!canManageVariables && (
				<p className="text-muted-foreground text-sm">
					Only organization owners and admins can change environment variables.
				</p>
			)}
			<div className="rounded-md border border-blue-500/30 bg-blue-500/5 p-3">
				<p className="text-sm text-blue-600 dark:text-blue-400">
					Variables set here are available to your build and to your worker at
					runtime under{" "}
					<code className="rounded bg-blue-500/10 px-1 py-0.5 text-xs font-mono">
						env.vars
					</code>
					. No declaration in{" "}
					<code className="rounded bg-blue-500/10 px-1 py-0.5 text-xs font-mono">
						ploy.yaml
					</code>{" "}
					is needed.
				</p>
			</div>
			<div className="space-y-4">
				{canManageVariables && (
					<div className="flex items-center justify-between">
						<Button
							size="sm"
							onClick={() => {
								handleOpenDialog();
							}}
						>
							<Plus className="mr-2 h-4 w-4" />
							Add Variable
						</Button>
					</div>
				)}
				{renderVariablesList()}
			</div>

			<Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
				<DialogContent className="max-w-2xl">
					{editingVariable ? (
						<form onSubmit={handleSubmit}>
							<DialogHeader>
								<DialogTitle>Edit Environment Variable</DialogTitle>
								<DialogDescription>
									Update the environment variable. Leave value empty to keep the
									current value.
								</DialogDescription>
							</DialogHeader>
							<div className="space-y-4 py-4">
								<div className="space-y-2">
									<Label htmlFor="key">Key</Label>
									<Input
										id="key"
										value={newKey}
										onChange={(e) => {
											setNewKey(e.target.value.toUpperCase());
										}}
										placeholder="DATABASE_URL"
										required={!editingVariable}
									/>
									<p className="text-xs text-muted-foreground">
										Must start with uppercase letter or underscore, and contain
										only uppercase letters, numbers, and underscores
									</p>
								</div>
								<div className="space-y-2">
									<Label htmlFor="value">Value</Label>
									<Input
										id="value"
										type="text"
										value={newValue}
										onChange={(e) => {
											setNewValue(e.target.value);
										}}
										placeholder="postgres://..."
										required={!editingVariable}
									/>
									{editingVariable && (
										<p className="text-xs text-muted-foreground">
											Leave empty to keep the current value
										</p>
									)}
								</div>
								<div className="flex items-center space-x-2">
									<Checkbox
										id="secret"
										checked={newKind === "secret"}
										disabled={editingVariable?.kind === "secret"}
										onCheckedChange={(checked) => {
											setNewKind(checked ? "secret" : "plaintext");
										}}
									/>
									<Label
										htmlFor="secret"
										className={`text-sm font-normal ${editingVariable?.kind === "secret" ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}
									>
										Secret (value will be hidden after creation)
									</Label>
								</div>
								{editingVariable?.kind === "secret" && (
									<p className="text-xs text-muted-foreground">
										Cannot change a secret to plaintext. Delete and recreate
										instead.
									</p>
								)}
							</div>
							<DialogFooter>
								<Button
									type="button"
									variant="outline"
									onClick={handleCloseDialog}
								>
									Cancel
								</Button>
								<Button
									type="submit"
									disabled={
										createVariableMutation.isPending ||
										updateVariableMutation.isPending
									}
								>
									Update
								</Button>
							</DialogFooter>
						</form>
					) : (
						<>
							<DialogHeader>
								<DialogTitle>Add Environment Variables</DialogTitle>
								<DialogDescription>
									Add environment variables to your project. They are available
									to your build and to your worker at runtime under env.vars.
								</DialogDescription>
							</DialogHeader>
							<Tabs defaultValue="single" className="w-full">
								<TabsList className="grid w-full grid-cols-2">
									<TabsTrigger value="single">Single</TabsTrigger>
									<TabsTrigger value="bulk">Bulk Paste</TabsTrigger>
								</TabsList>
								<TabsContent value="single" className="space-y-4 py-4">
									<form onSubmit={handleSubmit} className="space-y-4">
										<div className="space-y-2">
											<Label htmlFor="key">Key</Label>
											<Input
												id="key"
												value={newKey}
												onChange={(e) => {
													setNewKey(e.target.value.toUpperCase());
												}}
												placeholder="DATABASE_URL"
												required
											/>
											<p className="text-xs text-muted-foreground">
												Must start with uppercase letter or underscore, and
												contain only uppercase letters, numbers, and underscores
											</p>
										</div>
										<div className="space-y-2">
											<Label htmlFor="value">Value</Label>
											<Input
												id="value"
												type="text"
												value={newValue}
												onChange={(e) => {
													setNewValue(e.target.value);
												}}
												placeholder="postgres://..."
												required
											/>
										</div>
										<div className="flex items-center space-x-2">
											<Checkbox
												id="secret"
												checked={newKind === "secret"}
												onCheckedChange={(checked) => {
													setNewKind(checked ? "secret" : "plaintext");
												}}
											/>
											<Label
												htmlFor="secret"
												className="text-sm font-normal cursor-pointer"
											>
												Secret (value will be hidden after creation)
											</Label>
										</div>
										<DialogFooter>
											<Button
												type="button"
												variant="outline"
												onClick={handleCloseDialog}
											>
												Cancel
											</Button>
											<Button
												type="submit"
												disabled={createVariableMutation.isPending}
											>
												Add
											</Button>
										</DialogFooter>
									</form>
								</TabsContent>
								<TabsContent value="bulk" className="space-y-4 py-4">
									<div className="space-y-4">
										<div className="space-y-2">
											<Label htmlFor="bulkPaste">
												Paste Environment Variables
											</Label>
											<Textarea
												id="bulkPaste"
												value={bulkPasteValue}
												onChange={(e) => {
													setBulkPasteValue(e.target.value);
												}}
												placeholder={`NEXT_PUBLIC_TEST_ENV_VAR=public-var
TEST_ENV_VAR=private-var

ANOTHER_VAR=123`}
												rows={10}
												className="font-mono text-sm"
											/>
											<p className="text-xs text-muted-foreground">
												Format: KEY=value (one per line). Empty lines and lines
												starting with # are ignored.
											</p>
										</div>
										<div className="flex items-center space-x-2">
											<Checkbox
												id="bulkSecret"
												checked={newKind === "secret"}
												onCheckedChange={(checked) => {
													setNewKind(checked ? "secret" : "plaintext");
												}}
											/>
											<Label
												htmlFor="bulkSecret"
												className="text-sm font-normal cursor-pointer"
											>
												Mark all as secrets (values will be hidden after
												creation)
											</Label>
										</div>
										<DialogFooter>
											<Button
												type="button"
												variant="outline"
												onClick={handleCloseDialog}
											>
												Cancel
											</Button>
											<Button
												type="button"
												onClick={handleBulkPaste}
												disabled={createVariableMutation.isPending}
											>
												Add All
											</Button>
										</DialogFooter>
									</div>
								</TabsContent>
							</Tabs>
						</>
					)}
				</DialogContent>
			</Dialog>
		</div>
	);
}
