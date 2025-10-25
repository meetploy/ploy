"use client";

import { Trash2, Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { Badge } from "@/lib/components/badge";
import { Button } from "@/lib/components/button";
import { Checkbox } from "@/lib/components/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/lib/components/dialog";
import { Input } from "@/lib/components/input";
import { Label } from "@/lib/components/label";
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
import { Textarea } from "@/lib/components/textarea";
import { useApi } from "@/lib/fetch-client";

interface EnvironmentVariable {
	id: string;
	createdAt: string;
	updatedAt: string;
	projectId: string;
	key: string;
	value?: string;
	kind: "secret" | "plaintext";
	environment: "production" | "preview";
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
	const [newEnvironment, setNewEnvironment] = useState<
		"production" | "preview"
	>("production");
	const [bulkPasteValue, setBulkPasteValue] = useState("");

	const api = useApi();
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
			setNewEnvironment(variable.environment);
		} else {
			setEditingVariable(null);
			setNewKey("");
			setNewValue("");
			setNewKind("secret");
			setNewEnvironment("production");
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
		setNewEnvironment("production");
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
						environment: newEnvironment,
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
			toast.success(`Added ${successCount} environment variable(s)`);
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

		try {
			if (editingVariable) {
				const updateData: any = {
					key: newKey,
					kind: newKind,
					environment: newEnvironment,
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
					setVariables(
						variables.map((v) =>
							v.id === editingVariable.id ? updatedVariable : v,
						),
					);
					toast.success("Environment variable updated successfully");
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
						environment: newEnvironment,
					},
				});

				const newVariable = response.variable;
				if (newVariable) {
					setVariables([...variables, newVariable]);
					toast.success("Environment variable added successfully");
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

			setVariables(variables.filter((v) => v.id !== variableId));
			toast.success("Environment variable deleted successfully");
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: "Failed to delete environment variable",
			);
		}
	};

	const groupedVariables = {
		production: variables.filter((v) => v.environment === "production"),
		preview: variables.filter((v) => v.environment === "preview"),
	};

	const renderVariablesList = (
		envVariables: EnvironmentVariable[],
		envType: "production" | "preview",
	) => {
		if (envVariables.length === 0) {
			return (
				<p className="text-muted-foreground text-sm">
					No {envType} environment variables configured
				</p>
			);
		}

		return (
			<div className="space-y-2">
				{envVariables.map((variable) => (
					<div
						key={variable.id}
						className="flex items-center justify-between rounded-md border p-3"
					>
						<div className="flex-1 space-y-1">
							<div className="flex items-center gap-2">
								<code className="text-sm font-mono">{variable.key}</code>
								<Badge
									variant={variable.kind === "secret" ? "default" : "secondary"}
								>
									{variable.kind}
								</Badge>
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
						<div className="flex items-center gap-2">
							<Button
								variant="outline"
								size="sm"
								onClick={() => handleOpenDialog(variable)}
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
					</div>
				))}
			</div>
		);
	};

	return (
		<div className="space-y-6">
			<div className="space-y-4">
				<div className="flex items-center justify-between">
					<h3 className="text-lg font-medium">Production</h3>
					<Button size="sm" onClick={() => handleOpenDialog()}>
						<Plus className="mr-2 h-4 w-4" />
						Add Variable
					</Button>
				</div>
				{renderVariablesList(groupedVariables.production, "production")}
			</div>

			<div className="space-y-4">
				<div className="flex items-center justify-between">
					<h3 className="text-lg font-medium">Preview</h3>
				</div>
				{renderVariablesList(groupedVariables.preview, "preview")}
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
										onChange={(e) => setNewKey(e.target.value.toUpperCase())}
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
										onChange={(e) => setNewValue(e.target.value)}
										placeholder="postgres://..."
										required={!editingVariable}
									/>
									{editingVariable && (
										<p className="text-xs text-muted-foreground">
											Leave empty to keep the current value
										</p>
									)}
								</div>
								<div className="space-y-2">
									<Label htmlFor="environment">Environment</Label>
									<Select
										value={newEnvironment}
										onValueChange={(value: "production" | "preview") =>
											setNewEnvironment(value)
										}
									>
										<SelectTrigger>
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="production">Production</SelectItem>
											<SelectItem value="preview">Preview</SelectItem>
										</SelectContent>
									</Select>
								</div>
								<div className="flex items-center space-x-2">
									<Checkbox
										id="secret"
										checked={newKind === "secret"}
										onCheckedChange={(checked) =>
											setNewKind(checked ? "secret" : "plaintext")
										}
									/>
									<Label
										htmlFor="secret"
										className="text-sm font-normal cursor-pointer"
									>
										Secret (value will be hidden after creation)
									</Label>
								</div>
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
									Add environment variables to your project. You can add them
									one at a time or paste multiple variables.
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
												onChange={(e) =>
													setNewKey(e.target.value.toUpperCase())
												}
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
												onChange={(e) => setNewValue(e.target.value)}
												placeholder="postgres://..."
												required
											/>
										</div>
										<div className="space-y-2">
											<Label htmlFor="environment">Environment</Label>
											<Select
												value={newEnvironment}
												onValueChange={(value: "production" | "preview") =>
													setNewEnvironment(value)
												}
											>
												<SelectTrigger>
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="production">Production</SelectItem>
													<SelectItem value="preview">Preview</SelectItem>
												</SelectContent>
											</Select>
										</div>
										<div className="flex items-center space-x-2">
											<Checkbox
												id="secret"
												checked={newKind === "secret"}
												onCheckedChange={(checked) =>
													setNewKind(checked ? "secret" : "plaintext")
												}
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
												onChange={(e) => setBulkPasteValue(e.target.value)}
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
										<div className="space-y-2">
											<Label htmlFor="bulkEnvironment">Environment</Label>
											<Select
												value={newEnvironment}
												onValueChange={(value: "production" | "preview") =>
													setNewEnvironment(value)
												}
											>
												<SelectTrigger>
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="production">Production</SelectItem>
													<SelectItem value="preview">Preview</SelectItem>
												</SelectContent>
											</Select>
										</div>
										<div className="flex items-center space-x-2">
											<Checkbox
												id="bulkSecret"
												checked={newKind === "secret"}
												onCheckedChange={(checked) =>
													setNewKind(checked ? "secret" : "plaintext")
												}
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
