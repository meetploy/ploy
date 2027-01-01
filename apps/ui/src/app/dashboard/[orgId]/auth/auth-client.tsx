"use client";

import {
	Copy,
	Fingerprint,
	Hash,
	KeyRound,
	Link2,
	Mail,
	MailCheck,
	MonitorCheck,
	Database,
} from "lucide-react";
import Link from "next/link";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useMemo, useCallback, useState } from "react";
import { toast } from "sonner";

import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import {
	AUTH_BLOCKED_EMAIL_DOMAIN_LIMITS,
	AUTH_SCOPE_LIMITS,
	canManageOrganization,
	isValidAuthScope,
	normalizeAuthDisplayName,
	parseAuthScopes,
	AUTH_ALLOWED_SIGNUP_EMAIL_LIMITS,
	parseAllowedSignupEmailInput,
	parseBlockedEmailDomainInput,
} from "@meetploy/shared";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Label,
	Input,
	Button,
	Textarea,
} from "@meetploy/storybook";

import {
	EmailTemplatesSettings,
	serializeTemplates,
	templateDrafts,
} from "./email-templates";
import {
	sessionDraft,
	sessionDraftError,
	sessionFields,
	sessionFieldsChanged,
	SessionSettings,
} from "./session-settings";
import { SettingRow } from "./setting-row";
import { SignInRecordsSetting } from "./sign-in-records";
import { UsersPanel } from "./users-panel";

import type { paths } from "@/lib/api/v1";

export type ProjectsResponse =
	paths["/orgs/{id}/projects"]["get"]["responses"][200]["content"]["application/json"];
export type AuthBindingsResponse =
	paths["/orgs/{id}/auth-bindings"]["get"]["responses"][200]["content"]["application/json"];

type AuthBinding = AuthBindingsResponse["authBindings"][number];
type AuthProviderSettings = AuthBinding["providers"][number];
type AuthProviderId = AuthProviderSettings["provider"];
type AuthBindingUpdate = NonNullable<
	paths["/orgs/{id}/auth-bindings/{authBindingId}"]["patch"]["requestBody"]
>["content"]["application/json"];
type OrganizationEmail =
	paths["/orgs/{orgId}/email"]["get"]["responses"][200]["content"]["application/json"];

const PLATFORM_DOMAIN = "platform";
const LOCAL_PART_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._+-]*[A-Za-z0-9])?$/;

function localPartError(value: string): string | null {
	if (value.length === 0 || value.length > 64) {
		return "Use 1 to 64 characters.";
	}
	if (!LOCAL_PART_PATTERN.test(value) || value.includes("..")) {
		return "Use letters, digits, dots, hyphens, underscores or plus signs.";
	}
	return null;
}

interface Project {
	id: string;
	name: string;
}

interface Props {
	orgId: string;
	initialProjectsData: ProjectsResponse | null;
	initialAuthBindingsData: AuthBindingsResponse | null;
}

const PROVIDER_LABELS: Record<
	AuthProviderId,
	{ name: string; clientId: string; clientSecret: string; docs: string }
> = {
	google: {
		name: "Google",
		clientId: "Client ID",
		clientSecret: "Client secret",
		docs: "Create an OAuth client (Web application) in Google Cloud Console.",
	},
	apple: {
		name: "Apple",
		clientId: "Services ID",
		clientSecret: "Private key (.p8)",
		docs: "Create a Services ID and a Sign in with Apple key in Apple Developer.",
	},
	github: {
		name: "GitHub",
		clientId: "Client ID",
		clientSecret: "Client secret",
		docs: "Create an OAuth App in your GitHub developer settings.",
	},
};

const HOST_ONLY = "host-only";

const SCOPE_EXAMPLES: Partial<Record<AuthProviderId, string>> = {
	google: "https://www.googleapis.com/auth/calendar.readonly",
	github: "repo read:org",
};

interface ProviderDraft {
	enabled: boolean;
	clientId: string;
	clientSecret: string;
	teamId: string;
	keyId: string;
	scopes: string;
	audiences: string;
	authorizedParties: string;
	requireNonce: boolean;
}

function providerDraft(provider: AuthProviderSettings): ProviderDraft {
	return {
		enabled: provider.enabled,
		clientId: provider.clientId,
		clientSecret: "",
		teamId: provider.teamId ?? "",
		keyId: provider.keyId ?? "",
		scopes: provider.scopes.join(" "),
		audiences: provider.audiences.join(" "),
		authorizedParties: provider.authorizedParties.join(" "),
		requireNonce: provider.requireNonce,
	};
}

/** Client IDs typed into a field, separated by spaces, commas or lines. */
function clientIdList(value: string): string[] {
	return value
		.split(/[\s,]+/)
		.filter((id, index, ids) => id && ids.indexOf(id) === index);
}

function supportsNativeSignIn(provider: AuthProviderSettings): boolean {
	return provider.provider === "google" || provider.provider === "apple";
}

function scopesError(value: string): string | null {
	const scopes = parseAuthScopes(value);
	if (scopes.length > AUTH_SCOPE_LIMITS.count) {
		return `Use at most ${AUTH_SCOPE_LIMITS.count} scopes.`;
	}
	const invalid = scopes.find((scope) => !isValidAuthScope(scope));
	return invalid
		? `"${invalid.slice(0, 40)}" is not a valid scope. Separate scopes with spaces.`
		: null;
}

function providerChanged(
	draft: ProviderDraft,
	provider: AuthProviderSettings,
): boolean {
	return (
		draft.enabled !== provider.enabled ||
		draft.clientId !== provider.clientId ||
		draft.clientSecret !== "" ||
		draft.teamId !== (provider.teamId ?? "") ||
		draft.keyId !== (provider.keyId ?? "") ||
		customScopes(draft, provider).join(" ") !== provider.scopes.join(" ") ||
		clientIdList(draft.audiences).join(" ") !== provider.audiences.join(" ") ||
		clientIdList(draft.authorizedParties).join(" ") !==
			provider.authorizedParties.join(" ") ||
		draft.requireNonce !== provider.requireNonce
	);
}

/** The scopes to save; the identity scopes are always requested anyway. */
function customScopes(
	draft: ProviderDraft,
	provider: AuthProviderSettings,
): string[] {
	return parseAuthScopes(draft.scopes).filter(
		(scope) => !provider.identityScopes.includes(scope),
	);
}

function EmailSenderHint({ orgId, method }: { orgId: string; method: string }) {
	return (
		<p className="ml-7 text-xs text-muted-foreground">
			{method} are not offered until email is enabled for this organization.{" "}
			<Link
				href={`/dashboard/${orgId}/email`}
				className="text-primary hover:underline"
			>
				Set up email
			</Link>
		</p>
	);
}

function ProviderSettings({
	provider,
	draft,
	onChange,
	projectUrl,
	disabled,
}: {
	provider: AuthProviderSettings;
	draft: ProviderDraft;
	onChange: (draft: ProviderDraft) => void;
	projectUrl: string;
	disabled: boolean;
}) {
	const labels = PROVIDER_LABELS[provider.provider];
	const isApple = provider.provider === "apple";
	const callbackUrl = `${projectUrl}/_ploy/auth/callback/${provider.provider}`;
	const fieldId = (name: string) => `auth-${provider.provider}-${name}`;
	const scopeError = scopesError(draft.scopes);
	const hasCredentials =
		Boolean(draft.clientId) &&
		(provider.hasClientSecret || Boolean(draft.clientSecret)) &&
		(!isApple || (Boolean(draft.teamId) && Boolean(draft.keyId)));

	return (
		<div className="space-y-4 rounded-md border p-4">
			<SettingRow
				title={labels.name}
				description={
					hasCredentials
						? `Let users sign in with ${labels.name}.`
						: `Add your ${labels.name} credentials below to enable it.`
				}
				checked={draft.enabled}
				onCheckedChange={(enabled) => {
					onChange({ ...draft, enabled });
				}}
				disabled={disabled || (!draft.enabled && !hasCredentials)}
			/>
			<p className="text-xs text-muted-foreground">{labels.docs}</p>
			<div className="grid gap-4 md:grid-cols-2">
				<div className="space-y-2">
					<Label htmlFor={fieldId("client-id")}>{labels.clientId}</Label>
					<Input
						id={fieldId("client-id")}
						value={draft.clientId}
						autoComplete="off"
						disabled={disabled}
						onChange={(e) => {
							onChange({ ...draft, clientId: e.target.value });
						}}
					/>
				</div>
				{!isApple && (
					<div className="space-y-2">
						<Label htmlFor={fieldId("client-secret")}>
							{labels.clientSecret}
						</Label>
						<Input
							id={fieldId("client-secret")}
							type="password"
							value={draft.clientSecret}
							autoComplete="new-password"
							placeholder={
								provider.hasClientSecret
									? "Saved, leave blank to keep"
									: undefined
							}
							disabled={disabled}
							onChange={(e) => {
								onChange({ ...draft, clientSecret: e.target.value });
							}}
						/>
					</div>
				)}
				{isApple && (
					<>
						<div className="space-y-2">
							<Label htmlFor={fieldId("team-id")}>Team ID</Label>
							<Input
								id={fieldId("team-id")}
								value={draft.teamId}
								autoComplete="off"
								disabled={disabled}
								onChange={(e) => {
									onChange({ ...draft, teamId: e.target.value });
								}}
							/>
						</div>
						<div className="space-y-2">
							<Label htmlFor={fieldId("key-id")}>Key ID</Label>
							<Input
								id={fieldId("key-id")}
								value={draft.keyId}
								autoComplete="off"
								disabled={disabled}
								onChange={(e) => {
									onChange({ ...draft, keyId: e.target.value });
								}}
							/>
						</div>
						<div className="space-y-2 md:col-span-2">
							<Label htmlFor={fieldId("client-secret")}>
								{labels.clientSecret}
							</Label>
							<Textarea
								id={fieldId("client-secret")}
								value={draft.clientSecret}
								rows={4}
								className="font-mono text-xs"
								placeholder={
									provider.hasClientSecret
										? "Saved, leave blank to keep"
										: "-----BEGIN PRIVATE KEY-----"
								}
								disabled={disabled}
								onChange={(e) => {
									onChange({ ...draft, clientSecret: e.target.value });
								}}
							/>
						</div>
					</>
				)}
			</div>
			{provider.supportsCustomScopes && (
				<div className="space-y-2">
					<Label htmlFor={fieldId("scopes")}>Additional scopes</Label>
					<Input
						id={fieldId("scopes")}
						value={draft.scopes}
						autoComplete="off"
						placeholder={SCOPE_EXAMPLES[provider.provider]}
						aria-invalid={Boolean(scopeError)}
						disabled={disabled}
						onChange={(e) => {
							onChange({ ...draft, scopes: e.target.value });
						}}
					/>
					{scopeError ? (
						<p className="text-xs text-destructive">{scopeError}</p>
					) : (
						<p className="text-xs text-muted-foreground">
							Separate scopes with spaces. Always requested:{" "}
							<code className="font-mono">
								{provider.identityScopes.join(" ")}
							</code>
							. Your server code reads the user&apos;s {labels.name} token with{" "}
							<code className="font-mono">getProviderToken</code>; users approve
							new scopes the next time they sign in with {labels.name}.
						</p>
					)}
				</div>
			)}
			{supportsNativeSignIn(provider) && (
				<div className="space-y-4 border-t pt-4">
					<div>
						<p className="text-sm font-medium">Native app sign-in</p>
						<p className="text-xs text-muted-foreground">
							Apps send the ID token from{" "}
							{isApple ? "Sign in with Apple" : "Google Sign-In"} to{" "}
							<code className="font-mono">
								/_ploy/auth/oauth/{provider.provider}/id-token
							</code>{" "}
							or <code className="font-mono">signInWithIdToken</code>.
						</p>
					</div>
					<div className="space-y-2">
						<Label htmlFor={fieldId("audiences")}>
							{isApple ? "App bundle IDs" : "Additional client IDs"}
						</Label>
						<Input
							id={fieldId("audiences")}
							value={draft.audiences}
							autoComplete="off"
							placeholder={
								isApple
									? "com.example.app"
									: "123-web.apps.googleusercontent.com"
							}
							disabled={disabled}
							onChange={(e) => {
								onChange({ ...draft, audiences: e.target.value });
							}}
						/>
						<p className="text-xs text-muted-foreground">
							{isApple
								? "ID tokens issued to these bundle IDs are accepted besides the Services ID. Separate them with spaces."
								: "ID tokens issued to these client IDs are accepted besides the client ID above. Separate them with spaces."}
						</p>
					</div>
					{!isApple && (
						<div className="space-y-2">
							<Label htmlFor={fieldId("authorized-parties")}>
								Authorized parties (azp)
							</Label>
							<Input
								id={fieldId("authorized-parties")}
								value={draft.authorizedParties}
								autoComplete="off"
								placeholder="123-ios.apps.googleusercontent.com"
								disabled={disabled}
								onChange={(e) => {
									onChange({ ...draft, authorizedParties: e.target.value });
								}}
							/>
							<p className="text-xs text-muted-foreground">
								Your iOS and Android client IDs. When set, only tokens your apps
								requested are accepted.
							</p>
						</div>
					)}
					<SettingRow
						title="Require a nonce"
						description="Refuse ID tokens sent without a nonce. Recommended once every app version sends one."
						checked={draft.requireNonce}
						onCheckedChange={(requireNonce) => {
							onChange({ ...draft, requireNonce });
						}}
						disabled={disabled}
					/>
				</div>
			)}
			<div className="space-y-1">
				<Label>Callback URL</Label>
				<div className="flex items-center gap-2">
					<code className="flex-1 truncate rounded bg-muted px-2 py-1.5 font-mono text-xs">
						{callbackUrl}
					</code>
					<Button
						variant="outline"
						size="sm"
						onClick={() => {
							void navigator.clipboard.writeText(callbackUrl).then(() => {
								toast.success("Callback URL copied");
							});
						}}
					>
						<Copy className="h-4 w-4" />
					</Button>
				</div>
				<p className="text-xs text-muted-foreground">
					Register this URL with {labels.name}. Add the same path on every
					custom domain users sign in from.
				</p>
			</div>
		</div>
	);
}

function EmailSettings({
	orgId,
	authBinding,
	email,
	draft,
	onChange,
	disabled,
}: {
	orgId: string;
	authBinding: AuthBinding;
	email: OrganizationEmail | undefined;
	draft: EmailDraft;
	onChange: (draft: EmailDraft) => void;
	disabled: boolean;
}) {
	const approved = email?.access?.status === "approved";
	const domains = email?.domains ?? [];
	const platformDomain =
		domains.find((d) => d.kind === "platform")?.domain ?? null;
	const customDomains = domains.filter(
		(d) => d.kind === "custom" && d.status === "verified" && !d.receiveOnly,
	);
	const selectedDomain =
		draft.domainId === PLATFORM_DOMAIN
			? platformDomain
			: (domains.find((d) => d.id === draft.domainId)?.domain ?? null);
	const selectedUnavailable =
		draft.domainId !== PLATFORM_DOMAIN &&
		!customDomains.some((d) => d.id === draft.domainId);
	const error = localPartError(draft.localPart);
	const preview = `${draft.fromName.trim() || authBinding.projectName} <${draft.localPart || "noreply"}@${selectedDomain ?? "<org>.ploy.email"}>`;

	return (
		<Card>
			<CardHeader>
				<CardTitle>Emails</CardTitle>
				<CardDescription>
					Verification, password reset and sign-in link emails are sent through
					Ploy Email.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-6">
				{email && !approved && (
					<p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
						Auth emails are off until email is enabled for this organization.
						Until then, password reset and sign-in links are unavailable and
						email verification is not enforced.{" "}
						<Link
							href={`/dashboard/${orgId}/email`}
							className="text-primary hover:underline"
						>
							Set up email
						</Link>
					</p>
				)}
				<SettingRow
					title="Require email verification"
					description="Password users must open the link in their verification email before they can sign in."
					checked={draft.requireVerification}
					onCheckedChange={(requireVerification) => {
						onChange({ ...draft, requireVerification });
					}}
					disabled={disabled}
					icon={
						<MailCheck className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
					}
				/>
				<SettingRow
					title="Sign in only in the browser that signed up"
					description="Elsewhere, the verification link asks for a click before it verifies the address, and users sign in normally. When off, the link signs in the first browser that opens it, on any device."
					checked={draft.verificationLinkSameBrowser}
					onCheckedChange={(verificationLinkSameBrowser) => {
						onChange({ ...draft, verificationLinkSameBrowser });
					}}
					disabled={disabled}
					icon={
						<MonitorCheck className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
					}
				/>
				<div className="grid gap-4 md:grid-cols-2">
					<div className="space-y-2">
						<Label htmlFor="auth-email-domain">Send from</Label>
						<Select
							value={draft.domainId}
							onValueChange={(domainId) => {
								onChange({ ...draft, domainId });
							}}
							disabled={disabled}
						>
							<SelectTrigger id="auth-email-domain">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value={PLATFORM_DOMAIN}>
									{platformDomain ?? "Your organization's ploy.email domain"}
								</SelectItem>
								{customDomains.map((domain) => (
									<SelectItem key={domain.id} value={domain.id}>
										{domain.domain}
									</SelectItem>
								))}
								{selectedUnavailable && (
									<SelectItem value={draft.domainId}>
										{selectedDomain ?? "Removed domain"} (not verified)
									</SelectItem>
								)}
							</SelectContent>
						</Select>
						<p className="text-xs text-muted-foreground">
							{selectedUnavailable
								? "This domain is not verified, so emails are sent from the ploy.email domain."
								: "Add custom domains on the Email page."}
						</p>
					</div>
					<div className="space-y-2">
						<Label htmlFor="auth-email-local-part">Address</Label>
						<Input
							id="auth-email-local-part"
							value={draft.localPart}
							maxLength={64}
							autoComplete="off"
							disabled={disabled}
							onChange={(e) => {
								onChange({ ...draft, localPart: e.target.value.trim() });
							}}
						/>
						{error && <p className="text-xs text-destructive">{error}</p>}
					</div>
					<div className="space-y-2">
						<Label htmlFor="auth-email-from-name">Display name</Label>
						<Input
							id="auth-email-from-name"
							value={draft.fromName}
							maxLength={100}
							placeholder={authBinding.projectName}
							autoComplete="off"
							disabled={disabled}
							onChange={(e) => {
								onChange({
									...draft,
									fromName: e.target.value.replace(/[\r\n]/g, ""),
								});
							}}
						/>
						<p className="text-xs text-muted-foreground">
							Defaults to the project name.
						</p>
					</div>
				</div>
				<div className="space-y-1">
					<Label>From</Label>
					<code className="block truncate rounded bg-muted px-2 py-1.5 font-mono text-xs">
						{preview}
					</code>
				</div>
			</CardContent>
		</Card>
	);
}

function SessionDomainSetting({
	orgId,
	authBinding,
	value,
	onChange,
	disabled,
}: {
	orgId: string;
	authBinding: AuthBinding;
	value: string;
	onChange: (value: string) => void;
	disabled: boolean;
}) {
	const options = authBinding.cookieDomainOptions;
	const unavailable = value !== HOST_ONLY && !options.includes(value);
	return (
		<div className="space-y-2">
			<Label htmlFor="auth-cookie-domain">
				Share sessions across subdomains
			</Label>
			<Select value={value} onValueChange={onChange} disabled={disabled}>
				<SelectTrigger id="auth-cookie-domain" className="max-w-sm">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value={HOST_ONLY}>Off</SelectItem>
					{options.map((domain) => (
						<SelectItem key={domain} value={domain}>
							{domain}
						</SelectItem>
					))}
					{unavailable && (
						<SelectItem value={value}>{value} (not available)</SelectItem>
					)}
				</SelectContent>
			</Select>
			<p className="text-xs text-muted-foreground">
				{options.length === 0 ? (
					<>
						Verify a custom domain for this project to sign users in once across
						its subdomains.{" "}
						<Link
							href={`/dashboard/${orgId}/${authBinding.projectId}/settings/domains`}
							className="text-primary hover:underline"
						>
							Add a domain
						</Link>
					</>
				) : (
					"Sign users in once on the chosen domain and all of its subdomains; passkeys work on each of them. Every host under it receives the session cookie, so only pick a domain whose subdomains you trust."
				)}
			</p>
			{value !== (authBinding.cookieDomain ?? HOST_ONLY) && (
				<p className="text-xs text-muted-foreground">
					Applies to new sign-ins. Shared sessions stop working if their domain
					changes or loses verification; host-only sessions stay host-only. Keep
					another sign-in method available before changing the domain, then add
					and test a new passkey before removing the old one.
				</p>
			)}
			{unavailable && (
				<p className="text-xs text-destructive">
					This domain is no longer a verified custom domain of the project, so
					shared sessions are rejected and new sign-ins stay on each host.
				</p>
			)}
		</div>
	);
}

interface EmailDraft {
	requireVerification: boolean;
	verificationLinkSameBrowser: boolean;
	domainId: string;
	localPart: string;
	fromName: string;
}

function emailDraft(authBinding: AuthBinding): EmailDraft {
	return {
		requireVerification: authBinding.requireEmailVerification,
		verificationLinkSameBrowser: authBinding.verificationLinkSameBrowser,
		domainId: authBinding.emailDomainId ?? PLATFORM_DOMAIN,
		localPart: authBinding.emailFromLocalPart,
		fromName: authBinding.emailFromName ?? "",
	};
}

function AuthSettingsPanel({
	orgId,
	authBinding,
	email,
	onUpdate,
	isUpdating,
	canManage,
}: {
	orgId: string;
	authBinding: AuthBinding;
	email: OrganizationEmail | undefined;
	onUpdate: (settings: AuthBindingUpdate) => Promise<void>;
	isUpdating: boolean;
	canManage: boolean;
}) {
	const [passwordEnabled, setPasswordEnabled] = useState(
		authBinding.passwordEnabled,
	);
	const [passkeyEnabled, setPasskeyEnabled] = useState(
		authBinding.passkeyEnabled,
	);
	const [magicLinkEnabled, setMagicLinkEnabled] = useState(
		authBinding.magicLinkEnabled,
	);
	const [emailCodeEnabled, setEmailCodeEnabled] = useState(
		authBinding.emailCodeEnabled,
	);
	const [templates, setTemplates] = useState(() =>
		templateDrafts(authBinding.emailTemplates),
	);
	const savedTemplates = serializeTemplates(templates);
	const templatesChanged =
		JSON.stringify(savedTemplates) !==
		JSON.stringify(serializeTemplates(authBinding.emailTemplates));
	const emailApproved = email?.access?.status === "approved";
	const [allowSignups, setAllowSignups] = useState(authBinding.allowSignups);
	const [requireName, setRequireName] = useState(authBinding.requireName);
	const [displayName, setDisplayName] = useState(authBinding.displayName ?? "");
	const savedDisplayName = normalizeAuthDisplayName(displayName);
	const displayNameChanged =
		!savedDisplayName.ok ||
		savedDisplayName.name !== (authBinding.displayName ?? null);
	const [allowPlusAddresses, setAllowPlusAddresses] = useState(
		authBinding.allowPlusAddresses,
	);
	const [blockDisposableEmails, setBlockDisposableEmails] = useState(
		authBinding.blockDisposableEmails,
	);
	const [blockAbusiveIps, setBlockAbusiveIps] = useState(
		authBinding.blockAbusiveIps,
	);
	const [blockedDomainsDraft, setBlockedDomainsDraft] = useState(() =>
		authBinding.blockedEmailDomains.join("\n"),
	);
	const blockedDomains = parseBlockedEmailDomainInput(blockedDomainsDraft);
	const blockedDomainsError =
		blockedDomains.errors[0] ??
		(blockedDomains.domains.length >
		AUTH_BLOCKED_EMAIL_DOMAIN_LIMITS.projectCount
			? `Block at most ${AUTH_BLOCKED_EMAIL_DOMAIN_LIMITS.projectCount} domains.`
			: null);
	const savedBlockedDomains = [...blockedDomains.domains].sort();
	const blockedDomainsChanged =
		savedBlockedDomains.join(",") !==
		[...authBinding.blockedEmailDomains].sort().join(",");
	const [allowedEmailsDraft, setAllowedEmailsDraft] = useState(() =>
		authBinding.allowedSignupEmails.join("\n"),
	);
	const allowedEmails = parseAllowedSignupEmailInput(allowedEmailsDraft);
	const allowedEmailsError =
		allowedEmails.errors[0] ??
		(allowedEmails.entries.length > AUTH_ALLOWED_SIGNUP_EMAIL_LIMITS.count
			? `Allow at most ${AUTH_ALLOWED_SIGNUP_EMAIL_LIMITS.count} entries.`
			: null);
	const savedAllowedEmails = [...allowedEmails.entries].sort();
	const allowedEmailsChanged =
		savedAllowedEmails.join(",") !==
		[...authBinding.allowedSignupEmails].sort().join(",");
	const [previewsEnabled, setPreviewsEnabled] = useState(
		authBinding.previewsEnabled,
	);
	const [hooksEnabled, setHooksEnabled] = useState(authBinding.hooksEnabled);
	const [signInRecords, setSignInRecords] = useState(
		authBinding.signInRecordsEnabled,
	);
	const [session, setSession] = useState(() => sessionDraft(authBinding));
	const [cookieDomain, setCookieDomain] = useState(
		authBinding.cookieDomain ?? HOST_ONLY,
	);
	const savedCookieDomain = cookieDomain === HOST_ONLY ? null : cookieDomain;
	const cookieDomainChanged = savedCookieDomain !== authBinding.cookieDomain;
	const [providers, setProviders] = useState(() =>
		Object.fromEntries(
			authBinding.providers.map((p) => [p.provider, providerDraft(p)]),
		),
	);
	const [emailSettings, setEmailSettings] = useState(() =>
		emailDraft(authBinding),
	);
	const savedEmail = emailDraft(authBinding);
	const emailChanged =
		emailSettings.requireVerification !== savedEmail.requireVerification ||
		emailSettings.verificationLinkSameBrowser !==
			savedEmail.verificationLinkSameBrowser ||
		emailSettings.domainId !== savedEmail.domainId ||
		emailSettings.localPart !== savedEmail.localPart ||
		emailSettings.fromName.trim() !== savedEmail.fromName;
	const emailValid = localPartError(emailSettings.localPart) === null;

	const sessionValid = sessionDraftError(session) === null;
	const sessionChanged = sessionFieldsChanged(session, authBinding);
	const changedProviders = authBinding.providers.filter((p) =>
		providerChanged(providers[p.provider], p),
	);
	const hasChanges =
		passwordEnabled !== authBinding.passwordEnabled ||
		passkeyEnabled !== authBinding.passkeyEnabled ||
		magicLinkEnabled !== authBinding.magicLinkEnabled ||
		emailCodeEnabled !== authBinding.emailCodeEnabled ||
		allowSignups !== authBinding.allowSignups ||
		requireName !== authBinding.requireName ||
		displayNameChanged ||
		allowPlusAddresses !== authBinding.allowPlusAddresses ||
		blockDisposableEmails !== authBinding.blockDisposableEmails ||
		blockAbusiveIps !== authBinding.blockAbusiveIps ||
		blockedDomainsChanged ||
		allowedEmailsChanged ||
		previewsEnabled !== authBinding.previewsEnabled ||
		hooksEnabled !== authBinding.hooksEnabled ||
		signInRecords !== authBinding.signInRecordsEnabled ||
		sessionChanged ||
		cookieDomainChanged ||
		emailChanged ||
		templatesChanged ||
		changedProviders.length > 0;
	const hasSignInMethod =
		passwordEnabled ||
		passkeyEnabled ||
		magicLinkEnabled ||
		emailCodeEnabled ||
		Object.values(providers).some((p) => p.enabled);
	const scopesValid = authBinding.providers.every(
		(p) =>
			!p.supportsCustomScopes || !scopesError(providers[p.provider].scopes),
	);

	const handleSave = async () => {
		const providerUpdates: NonNullable<AuthBindingUpdate["providers"]> = {};
		for (const provider of changedProviders) {
			const draft = providers[provider.provider];
			providerUpdates[provider.provider] = {
				enabled: draft.enabled,
				...(draft.clientId ? { clientId: draft.clientId } : {}),
				...(draft.clientSecret ? { clientSecret: draft.clientSecret } : {}),
				...(provider.supportsCustomScopes
					? { scopes: customScopes(draft, provider) }
					: {}),
				...(provider.provider === "apple"
					? { teamId: draft.teamId || null, keyId: draft.keyId || null }
					: {}),
				...(supportsNativeSignIn(provider)
					? {
							audiences: clientIdList(draft.audiences),
							authorizedParties:
								provider.provider === "google"
									? clientIdList(draft.authorizedParties)
									: [],
							requireNonce: draft.requireNonce,
						}
					: {}),
			};
		}
		try {
			await onUpdate({
				passwordEnabled,
				passkeyEnabled,
				magicLinkEnabled,
				emailCodeEnabled,
				allowSignups,
				requireName,
				...(displayNameChanged && savedDisplayName.ok
					? { displayName: savedDisplayName.name }
					: {}),
				allowPlusAddresses,
				blockDisposableEmails,
				blockAbusiveIps,
				...(blockedDomainsChanged
					? { blockedEmailDomains: savedBlockedDomains }
					: {}),
				...(allowedEmailsChanged
					? { allowedSignupEmails: savedAllowedEmails }
					: {}),
				previewsEnabled,
				hooksEnabled,
				...(signInRecords && !authBinding.signInRecordsEnabled
					? { signInRecordsEnabled: true }
					: {}),
				...sessionFields(session),
				...(cookieDomainChanged ? { cookieDomain: savedCookieDomain } : {}),
				...(templatesChanged ? { emailTemplates: savedTemplates } : {}),
				...(emailChanged
					? {
							requireEmailVerification: emailSettings.requireVerification,
							verificationLinkSameBrowser:
								emailSettings.verificationLinkSameBrowser,
							emailDomainId:
								emailSettings.domainId === PLATFORM_DOMAIN
									? null
									: emailSettings.domainId,
							emailFromLocalPart: emailSettings.localPart,
							emailFromName: emailSettings.fromName.trim() || null,
						}
					: {}),
				...(changedProviders.length > 0 ? { providers: providerUpdates } : {}),
			});
			setProviders((current) =>
				Object.fromEntries(
					Object.entries(current).map(([id, draft]) => [
						id,
						{ ...draft, clientSecret: "" },
					]),
				),
			);
			toast.success("Auth settings saved");
		} catch (error) {
			toast.error(
				error instanceof Error ? error.message : "Failed to save settings",
			);
		}
	};

	const disabled = !canManage || isUpdating;

	return (
		<div className="space-y-6">
			{!canManage && (
				<p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
					Only organization owners and admins can change sign-in methods and
					provider credentials.
				</p>
			)}
			<Card>
				<CardHeader>
					<CardTitle>Display name</CardTitle>
					<CardDescription>
						The name your users see instead of the project name.
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-2">
					<Input
						id="auth-display-name"
						aria-label="Display name"
						value={displayName}
						placeholder={authBinding.projectName}
						aria-invalid={!savedDisplayName.ok}
						disabled={disabled}
						onChange={(e) => {
							setDisplayName(e.target.value);
						}}
					/>
					{savedDisplayName.ok ? (
						<p className="text-xs text-muted-foreground">
							Shown on the auth pages, in auth emails and in passkey prompts.
							Leave it empty to show the project name.
						</p>
					) : (
						<p className="text-xs text-destructive">{savedDisplayName.error}</p>
					)}
				</CardContent>
			</Card>
			<Card>
				<CardHeader>
					<CardTitle>Sign-in methods</CardTitle>
					<CardDescription>
						Choose how users sign in to this project.
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-6">
					<SettingRow
						title="Email and password"
						description="Passwords are hashed with scrypt before they are stored."
						checked={passwordEnabled}
						onCheckedChange={setPasswordEnabled}
						disabled={disabled}
						icon={<Mail className="mt-0.5 h-4 w-4 text-muted-foreground" />}
					/>
					<SettingRow
						title="Passkeys"
						description="Sign in with Face ID, Touch ID, Windows Hello or a security key."
						checked={passkeyEnabled}
						onCheckedChange={setPasskeyEnabled}
						disabled={disabled}
						icon={
							<Fingerprint className="mt-0.5 h-4 w-4 text-muted-foreground" />
						}
					/>
					<div className="space-y-2">
						<SettingRow
							title="Magic link (email sign-in link)"
							description="Email a one-time link that signs users in, or creates their account when sign-ups are allowed."
							checked={magicLinkEnabled}
							onCheckedChange={setMagicLinkEnabled}
							disabled={disabled}
							icon={<Link2 className="mt-0.5 h-4 w-4 text-muted-foreground" />}
						/>
						{magicLinkEnabled && email && !emailApproved && (
							<EmailSenderHint orgId={orgId} method="Sign-in links" />
						)}
					</div>
					<div className="space-y-2">
						<SettingRow
							title="Email code"
							description="Email a 6-digit one-time code, for users who read mail on another device. With magic links on too, one email carries both."
							checked={emailCodeEnabled}
							onCheckedChange={setEmailCodeEnabled}
							disabled={disabled}
							icon={<Hash className="mt-0.5 h-4 w-4 text-muted-foreground" />}
						/>
						{emailCodeEnabled && email && !emailApproved && (
							<EmailSenderHint orgId={orgId} method="Sign-in codes" />
						)}
					</div>
					<div className="space-y-3">
						<Label className="text-muted-foreground">Social sign-in</Label>
						{authBinding.providers.map((provider) => (
							<ProviderSettings
								key={provider.provider}
								provider={provider}
								draft={providers[provider.provider]}
								projectUrl={authBinding.projectUrl}
								disabled={disabled}
								onChange={(draft) => {
									setProviders((current) => ({
										...current,
										[provider.provider]: draft,
									}));
								}}
							/>
						))}
					</div>
				</CardContent>
			</Card>

			<Card>
				<CardHeader>
					<CardTitle>Sign-ups and sessions</CardTitle>
				</CardHeader>
				<CardContent className="space-y-6">
					<SettingRow
						title="Allow sign-ups"
						description="Let new users create accounts with any enabled method."
						checked={allowSignups}
						onCheckedChange={setAllowSignups}
						disabled={disabled}
					/>
					<SettingRow
						title="Require name"
						description="Require metadata.name during password and passkey sign-up."
						checked={requireName}
						onCheckedChange={setRequireName}
						disabled={disabled}
					/>
					<SettingRow
						title="Allow plus addresses"
						description="Let new users sign up with addresses like name+tag@example.com. When off, these sign-ups are refused; existing accounts can still sign in."
						checked={allowPlusAddresses}
						onCheckedChange={setAllowPlusAddresses}
						disabled={disabled}
					/>
					<SettingRow
						title="Block disposable emails"
						description="Refuse sign-ups from disposable and forwarding email providers such as mailinator.com and duck.com, and from domains whose mail goes to one. Existing accounts can still sign in."
						checked={blockDisposableEmails}
						onCheckedChange={setBlockDisposableEmails}
						disabled={disabled}
					/>
					<SettingRow
						title="Block abusive IP addresses"
						description="Refuse sign-ups and email verifications from IP addresses with a record of abuse, such as spam or attack sources. Those users are asked to try another network. Existing accounts can still sign in."
						checked={blockAbusiveIps}
						onCheckedChange={setBlockAbusiveIps}
						disabled={disabled}
					/>
					<div className="space-y-2">
						<Label htmlFor="auth-blocked-email-domains">
							Blocked email domains
						</Label>
						<Textarea
							id="auth-blocked-email-domains"
							value={blockedDomainsDraft}
							rows={3}
							className="font-mono text-xs"
							placeholder={"example.com\nexample.org"}
							aria-invalid={Boolean(blockedDomainsError)}
							disabled={disabled}
							onChange={(e) => {
								setBlockedDomainsDraft(e.target.value);
							}}
						/>
						{blockedDomainsError ? (
							<p className="text-xs text-destructive">{blockedDomainsError}</p>
						) : (
							<p className="text-xs text-muted-foreground">
								Refuse sign-ups from these domains and their subdomains, one per
								line. Existing accounts can still sign in.
							</p>
						)}
					</div>
					<div className="space-y-2">
						<Label htmlFor="auth-allowed-signup-emails">
							Allowed sign-up emails
						</Label>
						<Textarea
							id="auth-allowed-signup-emails"
							value={allowedEmailsDraft}
							rows={3}
							className="font-mono text-xs"
							placeholder={"jane@example.com\n@partner.example"}
							aria-invalid={Boolean(allowedEmailsError)}
							disabled={disabled}
							onChange={(e) => {
								setAllowedEmailsDraft(e.target.value);
							}}
						/>
						{allowedEmailsError ? (
							<p className="text-xs text-destructive">{allowedEmailsError}</p>
						) : (
							<p className="text-xs text-muted-foreground">
								These addresses, and every address of an @domain entry, skip all
								of the checks above, including the network check when they
								verify their email. Use it to let in someone whose sign-up was
								refused; they can then sign up again.
							</p>
						)}
					</div>
					<SettingRow
						title="Enable on previews"
						description="Previews use production users, sessions and database. Only trusted repository branches may deploy. Changes to preview database bindings apply after redeployment."
						checked={previewsEnabled}
						onCheckedChange={setPreviewsEnabled}
						disabled={disabled}
					/>
					<SettingRow
						title="Auth hooks"
						description="Call the auth hooks your app exports, such as beforeSignUp and afterSignIn. A before hook that fails or takes over 5 seconds blocks the sign-in; after hooks never do."
						checked={hooksEnabled}
						onCheckedChange={setHooksEnabled}
						disabled={disabled}
					/>
					<SignInRecordsSetting
						enabled={authBinding.signInRecordsEnabled}
						checked={signInRecords}
						onCheckedChange={setSignInRecords}
						onTurnOff={() =>
							onUpdate({
								signInRecordsEnabled: false,
								signInRecordsConfirmation: "DELETE",
							})
						}
						disabled={disabled}
					/>
					<SessionSettings
						draft={session}
						onChange={setSession}
						disabled={disabled}
					/>
					<SessionDomainSetting
						orgId={orgId}
						authBinding={authBinding}
						value={cookieDomain}
						onChange={setCookieDomain}
						disabled={disabled}
					/>
				</CardContent>
			</Card>

			<EmailSettings
				orgId={orgId}
				authBinding={authBinding}
				email={email}
				draft={emailSettings}
				onChange={setEmailSettings}
				disabled={disabled}
			/>

			<EmailTemplatesSettings
				orgId={orgId}
				authBindingId={authBinding.id}
				drafts={templates}
				onChange={setTemplates}
				disabled={disabled}
			/>

			<div className="flex items-center justify-end gap-3">
				{!hasSignInMethod && (
					<span className="text-sm text-destructive">
						Enable at least one sign-in method.
					</span>
				)}
				<Button
					onClick={() => {
						void handleSave();
					}}
					disabled={
						disabled ||
						!hasChanges ||
						!sessionValid ||
						!hasSignInMethod ||
						!emailValid ||
						!savedDisplayName.ok ||
						!scopesValid ||
						Boolean(blockedDomainsError) ||
						Boolean(allowedEmailsError)
					}
				>
					{isUpdating ? "Saving..." : "Save settings"}
				</Button>
			</div>
		</div>
	);
}

export function OrganizationAuthClient({
	orgId,
	initialProjectsData,
	initialAuthBindingsData,
}: Props) {
	const api = useApi();
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const projectIdParam = searchParams.get("project");

	const updateProjectQueryParam = useCallback(
		(projectId: string) => {
			const params = new URLSearchParams(searchParams.toString());
			params.set("project", projectId);
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
		},
		[searchParams, router, pathname],
	);

	// Fetch projects for the organization
	const { data: projectsData, isLoading: isLoadingProjects } = api.useQuery(
		"get",
		"/orgs/{id}/projects",
		{
			params: {
				path: {
					id: orgId,
				},
			},
		},
		{
			enabled: !!orgId,
			initialData: initialProjectsData ?? undefined,
		},
	);

	const projects = useMemo(
		() => (projectsData?.projects as Project[]) ?? [],
		[projectsData?.projects],
	);

	// Derive selected project ID from URL or default to "all"
	const selectedProjectId = useMemo(() => {
		if (projectIdParam === "all") {
			return "all";
		}
		if (projectIdParam && projects.some((p) => p.id === projectIdParam)) {
			return projectIdParam;
		}
		return "all";
	}, [projects, projectIdParam]);

	// The server prefetches auth bindings for the default view only (no project
	// filter). Seed the query with that data so the first render shows real
	// content; filtered queries fetch fresh on the client.
	const isDefaultAuthBindingsQuery = selectedProjectId === "all";

	// Fetch auth bindings
	const { data, isLoading, refetch } = api.useQuery(
		"get",
		"/orgs/{id}/auth-bindings",
		{
			params: {
				path: {
					id: orgId,
				},
				query: {
					projectId:
						selectedProjectId !== "all" ? selectedProjectId : undefined,
				},
			},
		},
		{
			enabled: !!orgId,
			initialData: isDefaultAuthBindingsQuery
				? (initialAuthBindingsData ?? undefined)
				: undefined,
		},
	);

	const authBindings = useMemo(
		() => data?.authBindings ?? [],
		[data?.authBindings],
	);
	const { selectedOrganization } = useDashboardContext();
	const canManage = canManageOrganization(selectedOrganization?.userRole);

	const { data: organizationEmail } = api.useQuery(
		"get",
		"/orgs/{orgId}/email",
		{ params: { path: { orgId } } },
		{ enabled: !!orgId },
	);

	// Update mutation
	const updateMutation = api.useMutation(
		"patch",
		"/orgs/{id}/auth-bindings/{authBindingId}",
	);

	const [selectedAuthBindingId, setSelectedAuthBindingId] = useState<
		string | null
	>(null);

	// Set default selected auth binding
	const currentAuthBinding = useMemo(() => {
		if (selectedAuthBindingId) {
			return authBindings.find((b) => b.id === selectedAuthBindingId);
		}
		return authBindings[0];
	}, [authBindings, selectedAuthBindingId]);

	const handleUpdateSettings = async (settings: AuthBindingUpdate) => {
		if (!currentAuthBinding || !orgId) {
			return;
		}

		await updateMutation.mutateAsync({
			params: {
				path: {
					id: orgId,
					authBindingId: currentAuthBinding.id,
				},
			},
			body: settings,
		});

		await refetch();
	};

	if (isLoadingProjects || isLoading) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<h2 className="text-3xl font-bold tracking-tight">Auth</h2>
					<div className="text-center py-8 text-muted-foreground">
						Loading...
					</div>
				</div>
			</div>
		);
	}

	if (projects.length === 0) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<h2 className="text-3xl font-bold tracking-tight">Auth</h2>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<KeyRound className="h-5 w-5" />
								No Projects
							</CardTitle>
							<CardDescription>
								Create a project to start using authentication.
							</CardDescription>
						</CardHeader>
					</Card>
				</div>
			</div>
		);
	}

	if (authBindings.length === 0) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<div className="flex items-center justify-between">
						<h2 className="text-3xl font-bold tracking-tight">Auth</h2>
						<div className="flex items-center gap-2">
							<span className="text-sm text-muted-foreground">Project:</span>
							<Select
								value={selectedProjectId ?? "all"}
								onValueChange={updateProjectQueryParam}
							>
								<SelectTrigger className="w-[200px]">
									<SelectValue placeholder="Select project" />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="all">All Projects</SelectItem>
									{projects.map((project) => (
										<SelectItem key={project.id} value={project.id}>
											{project.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					</div>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<KeyRound className="h-5 w-5" />
								No Auth Configured
							</CardTitle>
							<CardDescription>
								{selectedProjectId !== "all"
									? `The selected project does not have auth configured.`
									: "No projects in this organization have auth configured."}
							</CardDescription>
						</CardHeader>
						<CardContent>
							<p className="text-sm text-muted-foreground">
								Authentication is automatically enabled when you deploy a
								project with auth configured in your{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									ploy.yaml
								</code>{" "}
								file. For example:
							</p>
							<pre className="mt-3 rounded-md bg-muted p-3 text-sm font-mono">
								{`auth:
  binding: AUTH_DB`}
							</pre>
							<p className="mt-3 text-sm text-muted-foreground">
								This enables Ploy Auth for your project with user management,
								JWT tokens, and session handling.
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
					<h2 className="text-3xl font-bold tracking-tight">Auth</h2>
					<div className="flex items-center gap-4">
						<div className="flex items-center gap-2">
							<span className="text-sm text-muted-foreground">Project:</span>
							<Select
								value={selectedProjectId ?? "all"}
								onValueChange={updateProjectQueryParam}
							>
								<SelectTrigger className="w-[200px]">
									<SelectValue placeholder="Select project" />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="all">All Projects</SelectItem>
									{projects.map((project) => (
										<SelectItem key={project.id} value={project.id}>
											{project.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
						{authBindings.length > 1 && (
							<div className="flex items-center gap-2">
								<span className="text-sm text-muted-foreground">
									Auth Config:
								</span>
								<Select
									value={currentAuthBinding?.id ?? ""}
									onValueChange={setSelectedAuthBindingId}
								>
									<SelectTrigger className="w-[200px]">
										<SelectValue placeholder="Select auth config" />
									</SelectTrigger>
									<SelectContent>
										{authBindings.map((binding) => (
											<SelectItem key={binding.id} value={binding.id}>
												{binding.projectName}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						)}
					</div>
				</div>

				{currentAuthBinding && (
					<div className="flex items-center gap-4 text-sm text-muted-foreground">
						<span>
							Project:{" "}
							<code className="font-mono">
								{currentAuthBinding.projectName}
							</code>
						</span>
						<span>
							Database:{" "}
							<code className="font-mono">
								{currentAuthBinding.databaseName}
							</code>
						</span>
						<span>
							Binding:{" "}
							<code className="font-mono">
								{currentAuthBinding.bindingName}
							</code>
						</span>
					</div>
				)}

				{currentAuthBinding && orgId && (
					<>
						<section
							aria-labelledby="auth-user-data"
							className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3"
						>
							<div>
								<h3 id="auth-user-data" className="text-sm font-medium">
									User data
								</h3>
								<p className="text-sm text-muted-foreground">
									Browse users and sign-in data in your auth database.
								</p>
							</div>
							<Button
								variant="outline"
								size="sm"
								className="max-w-full"
								render={
									<Link
										href={`/dashboard/${orgId}/databases?db=${currentAuthBinding.databaseId}&tab=tables&table=ploy_users`}
									/>
								}
							>
								<Database className="mr-2 h-4 w-4" />
								<span className="truncate">
									{currentAuthBinding.databaseName}
								</span>
							</Button>
						</section>
						<UsersPanel
							key={currentAuthBinding.id}
							orgId={orgId}
							authBindingId={currentAuthBinding.id}
							canManage={canManage}
							signInRecordsEnabled={currentAuthBinding.signInRecordsEnabled}
						/>
						<AuthSettingsPanel
							key={`${currentAuthBinding.id}:${currentAuthBinding.updatedAt}`}
							orgId={orgId}
							authBinding={currentAuthBinding}
							email={organizationEmail}
							onUpdate={handleUpdateSettings}
							isUpdating={updateMutation.isPending}
							canManage={canManage}
						/>
					</>
				)}
			</div>
		</div>
	);
}
