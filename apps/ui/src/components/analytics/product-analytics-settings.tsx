"use client";

import { KeyRound, ShieldCheck } from "lucide-react";
import { useState, type ReactNode } from "react";

import { SENSITIVE_ANALYTICS_CLASS } from "@/lib/analytics-journey";
import { useAppConfig } from "@/lib/config";
import { useDashboardContext } from "@/lib/dashboard-context";
import {
	useProductMutation,
	useProductQuery,
	type AnalyticsKey,
	type ProductAnalyticsConfig,
} from "@/lib/product-analytics";

import { canManageOrganization } from "@meetploy/shared";
import {
	Badge,
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Input,
	Label,
	Textarea,
} from "@meetploy/storybook";

export function ProductAnalyticsSettings({ projectId }: { projectId: string }) {
	const config = useProductQuery<ProductAnalyticsConfig>(projectId, "config");
	const { selectedOrganization } = useDashboardContext();
	const canManage = canManageOrganization(selectedOrganization?.userRole);
	if (config.isPending) {
		return (
			<p className="text-muted-foreground py-10">
				Loading collection settings…
			</p>
		);
	}
	if (config.error) {
		return (
			<p role="alert" className="text-destructive">
				{config.error.message}
			</p>
		);
	}
	return (
		<div className="space-y-6">
			{!canManage && (
				<p className="text-muted-foreground text-sm">
					Only organization owners and admins can change collection settings and
					keys.
				</p>
			)}
			<CollectionSettings
				key={JSON.stringify(config.data)}
				projectId={projectId}
				config={config.data}
				canManage={canManage}
			/>
			<CollectionKeys projectId={projectId} canManage={canManage} />
		</div>
	);
}

function CollectionSettings({
	projectId,
	config,
	canManage,
}: {
	projectId: string;
	config: ProductAnalyticsConfig;
	canManage: boolean;
}) {
	const logsOff = useDashboardContext().selectedProject?.requestLogs === "off";
	const [enabled, setEnabled] = useState(config.enabled);
	const [authIdentityEnabled, setAuthIdentityEnabled] = useState(
		config.authIdentityEnabled ?? false,
	);
	const [identifiedUsersEnabled, setIdentifiedUsersEnabled] = useState(
		config.identifiedUsersEnabled ?? false,
	);
	const [correlationEnabled, setCorrelationEnabled] = useState(
		config.correlationEnabled ?? false,
	);
	const [origins, setOrigins] = useState(config.allowedOrigins.join("\n"));
	const [schemas, setSchemas] = useState(
		JSON.stringify(config.eventSchemas, null, 2),
	);
	const [limit, setLimit] = useState(config.monthlyEventLimit);
	const [retention, setRetention] = useState(config.retentionDays);
	const [validationError, setValidationError] = useState("");
	const [saved, setSaved] = useState(false);
	const save = useProductMutation<
		ProductAnalyticsConfig,
		ProductAnalyticsConfig
	>(projectId, "config", "PUT");
	const handleSave = () => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(schemas);
		} catch {
			setValidationError("Event schemas must be valid JSON.");
			return;
		}
		if (
			!Array.isArray(parsed) ||
			parsed.some(
				(value: unknown) =>
					typeof value !== "object" ||
					value === null ||
					!("name" in value) ||
					!("version" in value) ||
					!("properties" in value),
			)
		) {
			setValidationError(
				"Each event schema needs a name, version, and properties object.",
			);
			return;
		}
		setValidationError("");
		save.mutate(
			{
				enabled,
				authIdentityEnabled,
				identifiedUsersEnabled,
				correlationEnabled,
				allowedOrigins: origins
					.split(/\n|,/)
					.map((origin) => origin.trim())
					.filter(Boolean),
				eventSchemas: parsed as ProductAnalyticsConfig["eventSchemas"],
				monthlyEventLimit: limit,
				retentionDays: retention,
			},
			{ onSuccess: () => setSaved(true) },
		);
	};
	return (
		<Card>
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<ShieldCheck className="h-5 w-5" /> Collection & privacy
				</CardTitle>
				<CardDescription>
					Opt-in, explicit event schemas, and project-scoped publish keys. No
					page capture or identity stitching is enabled automatically.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-5">
				<fieldset disabled={!canManage || save.isPending} className="space-y-5">
					<Label className="flex items-center gap-3">
						<input
							type="checkbox"
							checked={enabled}
							disabled={logsOff && !enabled}
							onChange={(event) => setEnabled(event.target.checked)}
						/>
						Enable product event collection
					</Label>
					<div className="space-y-2">
						<Label className="mb-4 flex items-start gap-3">
							<input
								type="checkbox"
								checked={authIdentityEnabled}
								onChange={(event) =>
									setAuthIdentityEnabled(event.target.checked)
								}
								className="mt-1"
							/>
							<span>
								Enable verified Ploy Auth actors
								<span className="text-muted-foreground mt-1 block text-xs">
									Requires the signed Ploy Auth adapter and explicit consent.
									Generic event keys cannot assert verified actors. The Auth
									adapter rotates anonymous context at identification.
								</span>
							</span>
						</Label>
						<Label className="mb-4 flex items-start gap-3">
							<input
								type="checkbox"
								checked={identifiedUsersEnabled}
								onChange={(event) =>
									setIdentifiedUsersEnabled(event.target.checked)
								}
								className="mt-1"
							/>
							<span className="min-w-0">
								Enable identified users
								<span className="text-muted-foreground mt-1 block text-xs">
									Off by default. Lets identify() attach your stable user ID,
									email and organization ID to events. These values are
									encrypted at rest and searchable by exact match only.
									Identities asserted by a browser or server key are labels, not
									verified authentication. Collect consent before identifying
									and call reset() on logout. Turning this off stops new
									identification; existing people stay browsable and erasable
									below.
								</span>
								<code className="bg-muted mt-2 block overflow-x-auto rounded-md p-2 text-xs font-normal whitespace-pre">
									{`analytics.identify(user.id, {\n  email: user.email,\n  organizationId: org.id,\n});\n// on logout\nanalytics.reset();`}
								</code>
							</span>
						</Label>
						<Label className="mb-4 flex items-start gap-3">
							<input
								type="checkbox"
								checked={correlationEnabled}
								onChange={(event) =>
									setCorrelationEnabled(event.target.checked)
								}
								className="mt-1"
							/>
							<span>
								Enable cross-view correlation
								<span className="text-muted-foreground mt-1 block text-xs">
									Off by default. Links consented SDK context to the current Web
									pageview and same-origin requests sent with analytics.fetch()
									so a journey can show them together. Requires correlate: true
									in the SDK. The pageview open when consent is granted is
									linked too, even if it was recorded just before; nothing
									earlier is backfilled. No cookies, IP matching or cross-device
									tracking; Traffic and Web analytics counts are unchanged.
									Turning this off stops linking; it does not erase data.
								</span>
							</span>
						</Label>
						<Label htmlFor="analytics-origins">Allowed browser origins</Label>
						<Textarea
							id="analytics-origins"
							value={origins}
							onChange={(event) => setOrigins(event.target.value)}
							placeholder="https://your-app.example"
							rows={3}
						/>
						<p className="text-muted-foreground text-xs">
							One exact origin per line. Browser keys only accept requests from
							these origins; never expose server keys in a browser.
						</p>
					</div>
					<div className="grid gap-4 sm:grid-cols-2">
						<div className="space-y-2">
							<Label htmlFor="analytics-limit">Monthly event limit</Label>
							<Input
								id="analytics-limit"
								type="number"
								min={1}
								max={50000}
								value={limit}
								onChange={(event) => setLimit(Number(event.target.value))}
							/>
						</div>
						<div className="space-y-2">
							<Label htmlFor="analytics-retention">Retention days</Label>
							<Input
								id="analytics-retention"
								type="number"
								min={1}
								max={30}
								value={retention}
								onChange={(event) => setRetention(Number(event.target.value))}
							/>
						</div>
					</div>
					<div className="space-y-2">
						<Label htmlFor="analytics-schemas">Event schemas</Label>
						<Textarea
							id="analytics-schemas"
							value={schemas}
							onChange={(event) => setSchemas(event.target.value)}
							rows={10}
							className="font-mono text-xs"
						/>
						<p className="text-muted-foreground text-xs">
							JSON array of schemas with your event name, numeric version, and
							properties. Property rules support type (string, number, boolean),
							required, and redact. Unregistered events are rejected. Saved
							name/version schemas are immutable: keep existing versions and
							append a new version to change properties. Only a full analytics
							purge removes the registry.
						</p>
					</div>
					{canManage && (
						<Button onClick={handleSave} disabled={save.isPending}>
							{save.isPending ? "Saving…" : "Save collection settings"}
						</Button>
					)}
				</fieldset>
				{(validationError || save.error) && (
					<p role="alert" className="text-destructive text-sm">
						{validationError || save.error?.message}
					</p>
				)}
				{saved && (
					<p role="status" className="text-sm">
						Collection settings saved.
					</p>
				)}
				{canManage && <EraseIdentities projectId={projectId} />}
			</CardContent>
		</Card>
	);
}

function CollectionKeys({
	projectId,
	canManage,
}: {
	projectId: string;
	canManage: boolean;
}) {
	const { apiUrl } = useAppConfig();
	const keys = useProductQuery<{ keys: AnalyticsKey[] }>(projectId, "keys");
	const [name, setName] = useState("");
	const [kind, setKind] = useState<"browser" | "server">("browser");
	const [secret, setSecret] = useState("");
	const [copied, setCopied] = useState(false);
	const [copyError, setCopyError] = useState("");
	const create = useProductMutation<
		AnalyticsKey & { key: string },
		{ name: string; kind: "browser" | "server" }
	>(projectId, "keys", "POST");
	return (
		<Card>
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<KeyRound className="h-5 w-5" /> Publish keys
				</CardTitle>
				<CardDescription>
					Keys can write to this project, never read analytics. New keys are
					shown once.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-5">
				<div className="bg-muted rounded-lg p-3 text-sm">
					<span className="text-muted-foreground block text-xs">
						Ingestion endpoint
					</span>
					<code className="break-all">
						{apiUrl}/v1/product-analytics/ingest
					</code>
				</div>
				{canManage && (
					<form
						className="flex flex-wrap items-end gap-3"
						onSubmit={(event) => {
							event.preventDefault();
							create.mutate(
								{ name, kind },
								{
									onSuccess: (result) => {
										setSecret(result.key);
										setName("");
										setCopied(false);
										setCopyError("");
									},
								},
							);
						}}
					>
						<div className="min-w-0 flex-1 space-y-2">
							<Label htmlFor="analytics-key-name">Key name</Label>
							<Input
								id="analytics-key-name"
								value={name}
								onChange={(event) => setName(event.target.value)}
								maxLength={64}
								required
								placeholder="Production website"
							/>
						</div>
						<div className="space-y-2">
							<Label htmlFor="analytics-key-kind">Key type</Label>
							<select
								id="analytics-key-kind"
								className="border-input bg-background h-9 rounded-md border px-3 text-sm"
								value={kind}
								onChange={(event) =>
									setKind(
										event.target.value === "server" ? "server" : "browser",
									)
								}
							>
								<option value="browser">Browser</option>
								<option value="server">Server (secret)</option>
							</select>
						</div>
						<Button type="submit" disabled={!name.trim() || create.isPending}>
							{create.isPending ? "Creating…" : "Create key"}
						</Button>
					</form>
				)}
				{create.error && (
					<p role="alert" className="text-destructive text-sm">
						{create.error.message}
					</p>
				)}
				{keys.isPending ? (
					<p className="text-muted-foreground text-sm">Loading keys…</p>
				) : keys.error ? (
					<p role="alert" className="text-destructive text-sm">
						{keys.error.message}
					</p>
				) : keys.data?.keys.length === 0 ? (
					<p className="text-muted-foreground text-sm">
						No publish keys. Create a key after configuring your event schemas.
					</p>
				) : (
					<div className="divide-y">
						{keys.data?.keys.map((key) => (
							<div
								key={key.id}
								className="flex flex-wrap items-center gap-3 py-3"
							>
								<div className="min-w-0 flex-1">
									<p className="font-medium">{key.name}</p>
									<code className="text-muted-foreground text-xs">
										{key.prefix}…
									</code>
								</div>
								<Badge variant="outline">{key.kind}</Badge>
								{key.revokedAt ? (
									<Badge variant="secondary">Revoked</Badge>
								) : (
									canManage && (
										<RevokeKey
											projectId={projectId}
											keyId={key.id}
											name={key.name}
										/>
									)
								)}
							</div>
						))}
					</div>
				)}
				{canManage && <DeleteAnalytics projectId={projectId} />}
			</CardContent>
			<Dialog
				open={Boolean(secret)}
				onOpenChange={(open) => {
					if (!open) {
						setSecret("");
					}
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Save your publish key</DialogTitle>
						<DialogDescription>
							This key is only shown once. Server keys must stay on your server.
						</DialogDescription>
					</DialogHeader>
					<code className="bg-muted break-all rounded p-3 text-xs">
						{secret}
					</code>
					{copyError && (
						<p role="alert" className="text-destructive text-sm">
							{copyError}
						</p>
					)}
					<DialogFooter>
						<Button
							onClick={() => {
								void navigator.clipboard.writeText(secret).then(
									() => setCopied(true),
									() =>
										setCopyError(
											"Clipboard unavailable. Copy the key manually before closing.",
										),
								);
							}}
						>
							{copied ? "Copied" : "Copy key"}
						</Button>
						<Button variant="outline" onClick={() => setSecret("")}>
							Close
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</Card>
	);
}

function RevokeKey({
	projectId,
	keyId,
	name,
}: {
	projectId: string;
	keyId: string;
	name: string;
}) {
	const revoke = useProductMutation<
		{ success: boolean },
		{ confirmation: "DELETE" }
	>(projectId, `keys/${encodeURIComponent(keyId)}`, "DELETE");
	return (
		<DestructiveConfirmation
			title={`Revoke ${name}?`}
			description="This key will stop accepting events immediately and cannot be restored."
			trigger="Revoke"
			pending={revoke.isPending}
			error={revoke.error?.message}
			onConfirm={(done) =>
				revoke.mutate({ confirmation: "DELETE" }, { onSuccess: done })
			}
		/>
	);
}

function EraseIdentities({ projectId }: { projectId: string }) {
	const erase = useProductMutation<
		{
			success: boolean;
			deletedPeople: number;
			unlinkedPageviews: number;
			unlinkedRequests: number;
		},
		{ confirmation: "DELETE" }
	>(projectId, "people", "DELETE");
	return (
		<div className="border-destructive/30 border-t pt-5">
			<h3 className="text-sm font-medium">Erase identified people</h3>
			<p className="text-muted-foreground mb-3 text-sm">
				Permanently delete every identified profile and unlink all pageviews and
				requests from them. Product events are kept without identity. Turning a
				setting off never does this.
			</p>
			<DestructiveConfirmation
				title="Erase all identified people?"
				description="Every profile and journey link is permanently deleted. Product events remain, but can no longer be tied to a user ID, email or organization."
				trigger="Erase identified people"
				pending={erase.isPending}
				error={erase.error?.message}
				onConfirm={(done) =>
					erase.mutate({ confirmation: "DELETE" }, { onSuccess: done })
				}
			/>
			{erase.data && (
				<p role="status" className="mt-2 text-sm">
					Erased {erase.data.deletedPeople.toLocaleString()} people and unlinked{" "}
					{erase.data.unlinkedPageviews.toLocaleString()} pageviews and{" "}
					{erase.data.unlinkedRequests.toLocaleString()} requests.
				</p>
			)}
		</div>
	);
}

function DeleteAnalytics({ projectId }: { projectId: string }) {
	const remove = useProductMutation<
		{ success: boolean },
		{ confirmation: "DELETE" }
	>(projectId, "config", "DELETE");
	return (
		<div className="border-destructive/30 border-t pt-5">
			<h3 className="text-sm font-medium">Delete product analytics</h3>
			<p className="text-muted-foreground mb-3 text-sm">
				Permanently remove this project’s product events, configuration, and
				publish keys. Request analytics is unaffected.
			</p>
			<DestructiveConfirmation
				title="Delete all product analytics?"
				description="All product events, schemas, and keys for this project will be permanently deleted. This cannot be undone."
				trigger="Delete product analytics"
				pending={remove.isPending}
				error={remove.error?.message}
				onConfirm={(done) =>
					remove.mutate({ confirmation: "DELETE" }, { onSuccess: done })
				}
			/>
		</div>
	);
}

export function DestructiveConfirmation({
	title,
	description,
	trigger,
	triggerLabel,
	triggerVariant = "destructive",
	disabled = false,
	pending,
	error,
	onConfirm,
	blocked = false,
	children,
}: {
	title: string;
	description: string;
	trigger: string;
	triggerLabel?: string;
	triggerVariant?: "destructive" | "ghost" | "outline";
	disabled?: boolean;
	pending: boolean;
	error?: string;
	onConfirm: (done: () => void) => void;
	/** Something in `children` still has to be confirmed. */
	blocked?: boolean;
	children?: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const [confirmation, setConfirmation] = useState("");
	return (
		<>
			<Button
				variant={triggerVariant}
				size="sm"
				className={`${SENSITIVE_ANALYTICS_CLASS}${
					triggerVariant === "ghost"
						? " text-destructive hover:text-destructive"
						: ""
				}`}
				disabled={disabled}
				aria-label={triggerLabel}
				onClick={() => {
					setConfirmation("");
					setOpen(true);
				}}
			>
				{trigger}
			</Button>
			<Dialog
				open={open}
				onOpenChange={(next) => {
					if (!pending) {
						setOpen(next);
					}
				}}
			>
				<DialogContent className={SENSITIVE_ANALYTICS_CLASS}>
					<DialogHeader>
						<DialogTitle>{title}</DialogTitle>
						<DialogDescription>{description}</DialogDescription>
					</DialogHeader>
					{children}
					<Label htmlFor="analytics-delete-confirmation">
						Type DELETE to confirm
					</Label>
					<Input
						id="analytics-delete-confirmation"
						value={confirmation}
						onChange={(event) => setConfirmation(event.target.value)}
						autoComplete="off"
					/>
					{error && (
						<p role="alert" className="text-destructive text-sm">
							{error}
						</p>
					)}
					<DialogFooter>
						<Button
							variant="outline"
							onClick={() => setOpen(false)}
							disabled={pending}
						>
							Cancel
						</Button>
						<Button
							variant="destructive"
							disabled={confirmation !== "DELETE" || blocked || pending}
							onClick={() => onConfirm(() => setOpen(false))}
						>
							{pending ? "Working…" : trigger}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}
