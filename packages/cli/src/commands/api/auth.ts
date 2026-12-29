/* eslint-disable no-console */
/**
 * Auth subcommand for API: Ploy Auth settings of each project.
 */

import { readFile } from "node:fs/promises";

import { Command, InvalidArgumentError, Option } from "commander";

import { getApiClient } from "@/lib/api-client.js";
import { exitOnApiError, requireData } from "@/lib/api-request.js";
import { parseIntStrict, parseMaxLifetime } from "@/lib/cli.js";

import {
	parseAllowedSignupEmailInput,
	parseBlockedEmailDomainInput,
} from "@meetploy/shared";

import { resolveEmailDomain } from "./email.js";

import type { paths } from "@/lib/api/v1.js";

type AuthBindingsResponse =
	paths["/orgs/{id}/auth-bindings"]["get"]["responses"]["200"]["content"]["application/json"];
export type AuthBinding = AuthBindingsResponse["authBindings"][number];
type UpdateAuthBindingBody = NonNullable<
	paths["/orgs/{id}/auth-bindings/{authBindingId}"]["patch"]["requestBody"]
>["content"]["application/json"];
type UpdateAuthBindingResponse =
	paths["/orgs/{id}/auth-bindings/{authBindingId}"]["patch"]["responses"]["200"]["content"]["application/json"];
type EmailPreviewBody = NonNullable<
	paths["/orgs/{id}/auth-bindings/{authBindingId}/email-preview"]["post"]["requestBody"]
>["content"]["application/json"];
type EmailPreviewResponse =
	paths["/orgs/{id}/auth-bindings/{authBindingId}/email-preview"]["post"]["responses"]["200"]["content"]["application/json"];

type ImportAuthUsersBody = NonNullable<
	paths["/orgs/{id}/auth-bindings/{authBindingId}/users/import"]["post"]["requestBody"]
>["content"]["application/json"];

export interface AuthImportOptions {
	org: string;
	file: string;
}

export const AUTH_EMAIL_KINDS = [
	"verify_email",
	"magic_link",
	"email_code",
	"reset_password",
	"password_changed",
] as const;

export interface AuthListOptions {
	org: string;
	project?: string;
	json?: boolean;
}

export interface AuthUpdateOptions {
	org: string;
	json?: boolean;
	allowSignups?: boolean;
	requireName?: boolean;
	displayName?: string | false;
	allowPlusAddresses?: boolean;
	blockDisposableEmails?: boolean;
	blockAbusiveIps?: boolean;
	blockedEmailDomains?: string[];
	allowedSignupEmails?: string[];
	password?: boolean;
	passkey?: boolean;
	magicLink?: boolean;
	emailCode?: boolean;
	requireEmailVerification?: boolean;
	verificationLinkSameBrowser?: boolean;
	signInRecords?: boolean;
	yes?: boolean;
	sessionExpiry?: number;
	sessionUpdateAge?: number;
	sessionMaxLifetime?: number | null;
	sessionCookieCache?: number;
	accessTokenTtl?: number;
	provider?: NativeProvider;
	audience?: string[];
	authorizedParty?: string[];
	requireNonce?: boolean;
	emailDomain?: string;
	emailFromLocalPart?: string;
	emailFromName?: string;
	templates?: string;
}

export interface AuthEmailPreviewOptions {
	org: string;
	kind: EmailPreviewBody["kind"];
	template?: string;
	html?: boolean;
	json?: boolean;
}

const NATIVE_PROVIDERS = ["google", "apple"] as const;
type NativeProvider = (typeof NATIVE_PROVIDERS)[number];

/** A comma-separated domain list; `none` clears it. */
export function parseBlockedEmailDomainsOption(value: string): string[] {
	if (value.trim() === "none") {
		return [];
	}
	const { domains, errors } = parseBlockedEmailDomainInput(value);
	if (errors.length > 0) {
		throw new InvalidArgumentError(errors.join("; "));
	}
	return domains;
}

/** A comma-separated list of addresses and @domains; `none` clears it. */
export function parseAllowedSignupEmailsOption(value: string): string[] {
	if (value.trim() === "none") {
		return [];
	}
	const { entries, errors } = parseAllowedSignupEmailInput(value);
	if (errors.length > 0) {
		throw new InvalidArgumentError(errors.join("; "));
	}
	return entries;
}

/** Collects a repeatable option; `none` clears the list. */
function collectClientId(value: string, previous?: string[]): string[] {
	return value === "none" ? [] : [...(previous ?? []), value];
}

const AUTH_HINTS = {
	403: "Only organization owners and admins can change auth settings.",
	404: "The auth binding was not found. Run 'ploy api auth list --org <id>' to list them.",
};

export function createAuthCommand(): Command {
	const auth = new Command("auth").description(
		"Manage Ploy Auth settings of your projects via the Ploy API",
	);

	auth
		.command("list")
		.alias("ls")
		.description("List the auth bindings (one per project with auth)")
		.requiredOption("--org <id>", "Organization ID")
		.option("--project <id>", "Only the binding of this project")
		.option("--json", "Output as JSON (useful for scripts and agents)")
		.action(async (options: AuthListOptions) => {
			await listAuthBindings(options);
		});

	auth
		.command("update <binding>")
		.alias("set")
		.description("Change the auth settings of a project")
		.requiredOption("--org <id>", "Organization ID")
		.option("--allow-signups", "Let new users sign up")
		.option("--no-allow-signups", "Only existing users can sign in")
		.option("--require-name", "Ask for a name at sign-up")
		.option("--no-require-name", "Do not ask for a name at sign-up")
		.option(
			"--display-name <name>",
			"Name shown on the auth pages, in auth emails and in passkey prompts",
		)
		.option("--no-display-name", "Show the project's name again")
		.option(
			"--allow-plus-addresses",
			"Accept sign-ups from addresses like name+tag@example.com",
		)
		.option(
			"--no-allow-plus-addresses",
			"Refuse sign-ups from addresses containing a plus sign",
		)
		.option(
			"--block-disposable-emails",
			"Refuse sign-ups from disposable and forwarding email domains",
		)
		.option(
			"--no-block-disposable-emails",
			"Accept sign-ups from disposable and forwarding email domains",
		)
		.option(
			"--block-abusive-ips",
			"Refuse sign-ups from IP addresses with an abusive reputation",
		)
		.option(
			"--no-block-abusive-ips",
			"Accept sign-ups whatever the IP address's reputation",
		)
		.option(
			"--blocked-email-domains <domains>",
			"Comma-separated domains to refuse sign-ups from, subdomains included; replaces the list ('none' clears it)",
			parseBlockedEmailDomainsOption,
		)
		.option(
			"--allowed-signup-emails <entries>",
			"Comma-separated addresses and @domains that skip sign-up screening, e.g. jane@x.com,@corp.com; replaces the list ('none' clears it)",
			parseAllowedSignupEmailsOption,
		)
		.option("--password", "Enable email and password sign-in")
		.option("--no-password", "Disable email and password sign-in")
		.option("--passkey", "Enable passkey sign-in")
		.option("--no-passkey", "Disable passkey sign-in")
		.option("--magic-link", "Enable email sign-in links")
		.option("--no-magic-link", "Disable email sign-in links")
		.option("--email-code", "Enable email sign-in codes")
		.option("--no-email-code", "Disable email sign-in codes")
		.option(
			"--require-email-verification",
			"Keep unverified password users out",
		)
		.option(
			"--no-require-email-verification",
			"Let unverified password users sign in",
		)
		.option(
			"--verification-link-same-browser",
			"Sign in from the verification link only in the browser that signed up",
		)
		.option(
			"--no-verification-link-same-browser",
			"Sign in the first browser that opens the verification link",
		)
		.option(
			"--sign-in-records",
			"Keep each user's sign-ins (time, IP address, browser, method, result) for 90 days; describe them in your app's privacy policy first",
		)
		.option(
			"--no-sign-in-records",
			"Stop keeping sign-ins and delete the kept ones; needs --yes",
		)
		.option("--yes", "Confirm deleting the sign-in records")
		.option(
			"--session-expiry <seconds>",
			"Session lifetime in seconds (300 to 7776000)",
			parseIntStrict,
		)
		.option(
			"--session-update-age <seconds>",
			"Extend a used session once its expiry is this old; 0 keeps a fixed expiry",
			parseIntStrict,
		)
		.option(
			"--session-max-lifetime <seconds>",
			"Lower age cap in seconds (3600 to 34560000); 'none' keeps the 400-day token ceiling",
			parseMaxLifetime,
		)
		.option(
			"--session-cookie-cache <seconds>",
			"Seconds /me may answer from a signed cookie (0 to 600); 0 turns it off",
			parseIntStrict,
		)
		.option(
			"--access-token-ttl <seconds>",
			"Seconds a native access token is valid before it is refreshed (300 to 86400)",
			parseIntStrict,
		)
		.addOption(
			new Option(
				"--provider <provider>",
				"Social provider the native sign-in options below apply to",
			).choices(NATIVE_PROVIDERS),
		)
		.option(
			"--audience <clientId>",
			"Client ID accepted as a native ID token's aud besides the client ID, e.g. the iOS bundle ID (repeatable; 'none' clears)",
			collectClientId,
		)
		.option(
			"--authorized-party <clientId>",
			"Google: client ID accepted as a native ID token's azp, e.g. the iOS client ID (repeatable; 'none' clears)",
			collectClientId,
		)
		.option("--require-nonce", "Refuse native ID tokens without a nonce")
		.option("--no-require-nonce", "Accept native ID tokens without a nonce")
		.option(
			"--email-domain <domain>",
			"Domain auth emails are sent from (name or ID), or 'none'",
		)
		.option(
			"--email-from-local-part <local>",
			"Sender address before the @, e.g. 'noreply'",
		)
		.option(
			"--email-from-name <name>",
			"Sender display name; an empty string removes it",
		)
		.option(
			"--templates <file>",
			"JSON file with email template overrides, replacing all current ones ('null' restores the defaults)",
		)
		.option("--json", "Output the updated binding as JSON")
		.addHelpText(
			"after",
			[
				"",
				"<binding> is an auth binding ID, project ID, or project name.",
				"",
				`Template keys: ${AUTH_EMAIL_KINDS.join(", ")}; each takes`,
				"subject, heading, body, and buttonLabel.",
				"",
				"Examples:",
				"  ploy api auth update my-app --org org123 --no-allow-signups",
				"  ploy api auth update my-app --org org123 --display-name 'Acme'",
				"  ploy api auth update my-app --org org123 --blocked-email-domains a.com,b.com",
				"  ploy api auth update my-app --org org123 --allowed-signup-emails jane@x.com,@corp.com",
				"  ploy api auth update my-app --org org123 --email-domain mail.example.com \\",
				"    --email-from-local-part noreply --email-from-name 'Acme'",
				"  ploy api auth update my-app --org org123 --magic-link --require-email-verification",
				"  ploy api auth update my-app --org org123 --templates ./auth-emails.json",
				"  ploy api auth update my-app --org org123 --provider apple \\",
				"    --audience com.example.app --require-nonce",
				"  ploy api auth update my-app --org org123 --provider google \\",
				"    --authorized-party 123-ios.apps.googleusercontent.com",
			].join("\n"),
		)
		.action(async (ref: string, options: AuthUpdateOptions) => {
			await updateAuthBinding(ref, options);
		});

	auth
		.command("email-preview <binding>")
		.description("Render an auth email with the project's settings")
		.requiredOption("--org <id>", "Organization ID")
		.addOption(
			new Option("--kind <kind>", "Which email to render")
				.choices(AUTH_EMAIL_KINDS)
				.makeOptionMandatory(),
		)
		.option(
			"--template <file>",
			"JSON file with an unsaved template override to preview",
		)
		.option("--html", "Print the HTML body instead of the text body")
		.option("--json", "Output subject, html, and text as JSON")
		.action(async (ref: string, options: AuthEmailPreviewOptions) => {
			await previewAuthEmail(ref, options);
		});

	auth
		.command("import <binding>")
		.description("Import up to 100 users without changing existing users")
		.requiredOption("--org <id>", "Organization ID")
		.requiredOption(
			"--file <json>",
			"Sensitive JSON file containing {users: [...]}",
		)
		.addHelpText(
			"after",
			[
				"",
				"<binding> is an auth binding ID, project ID, or project name.",
				"Each file must contain 1–100 users; split larger imports into separate batches.",
				"Each batch is atomic and insert-only: existing IDs, emails, or identities cause a conflict.",
				"Keep import files private; password hashes are sensitive credentials.",
			].join("\n"),
		)
		.action(async (ref: string, options: AuthImportOptions) => {
			await importAuthUsers(ref, options);
		});

	return auth;
}

async function fetchAuthBindings(
	orgId: string,
	projectId?: string,
): Promise<AuthBinding[]> {
	const client = await getApiClient();
	const { authBindings } = await requireData<AuthBindingsResponse>(
		client.GET("/orgs/{id}/auth-bindings", {
			params: {
				path: { id: orgId },
				query: projectId ? { projectId } : undefined,
			},
		}),
		"Failed to list auth bindings",
	);
	return authBindings;
}

/** Finds a binding by its ID, its project's ID, or its project's name. */
export async function resolveAuthBinding(
	orgId: string,
	ref: string,
): Promise<AuthBinding> {
	const bindings = await fetchAuthBindings(orgId);
	const found =
		bindings.find((binding) => binding.id === ref) ??
		bindings.find((binding) => binding.projectId === ref) ??
		bindings.find((binding) => binding.projectName === ref);
	if (!found) {
		console.error(
			`Error: No auth binding '${ref}' in this organization. Auth bindings are created by the first deployment with 'auth' in ploy.yaml; run 'ploy api auth list --org ${orgId}' to list them.`,
		);
		process.exit(1);
	}
	return found;
}

function signInMethods(binding: AuthBinding): string {
	const methods = [
		binding.passwordEnabled ? "password" : null,
		binding.passkeyEnabled ? "passkey" : null,
		binding.magicLinkEnabled ? "link" : null,
		binding.emailCodeEnabled ? "code" : null,
		...binding.providers
			.filter((provider) => provider.enabled)
			.map((provider) => provider.provider),
	].filter(Boolean);
	return methods.length > 0 ? methods.join(",") : "-";
}

function sender(binding: AuthBinding): string {
	if (!binding.emailDomainId) {
		return "-";
	}
	const address = `${binding.emailFromLocalPart}@<email domain ${binding.emailDomainId}>`;
	return binding.emailFromName
		? `${binding.emailFromName} (${address})`
		: address;
}

function printBinding(binding: AuthBinding): void {
	const templates = Object.keys(binding.emailTemplates ?? {});
	console.log(`${binding.projectName}  (${binding.id})`);
	console.log(`  Project:              ${binding.projectId}`);
	console.log(
		`  Sign-ups:             ${binding.allowSignups ? "open" : "closed"}`,
	);
	console.log(`  Require name:         ${binding.requireName ? "yes" : "no"}`);
	console.log(
		`  Display name:         ${binding.displayName ?? `none (shows ${binding.projectName})`}`,
	);
	console.log(
		`  Plus addresses:       ${binding.allowPlusAddresses ? "allowed" : "refused at sign-up"}`,
	);
	console.log(
		`  Disposable emails:    ${binding.blockDisposableEmails ? "refused at sign-up" : "allowed"}`,
	);
	console.log(
		`  Abusive IPs:          ${binding.blockAbusiveIps ? "refused at sign-up" : "allowed"}`,
	);
	console.log(
		`  Blocked domains:      ${binding.blockedEmailDomains.length > 0 ? binding.blockedEmailDomains.join(", ") : "none"}`,
	);
	console.log(
		`  Allowed sign-ups:     ${binding.allowedSignupEmails.length > 0 ? binding.allowedSignupEmails.join(", ") : "none"}`,
	);
	console.log(`  Sign-in methods:      ${signInMethods(binding)}`);
	console.log(
		`  Email verification:   ${binding.requireEmailVerification ? "required" : "not required"}`,
	);
	console.log(
		`  Verification link:    signs in ${binding.verificationLinkSameBrowser ? "only the browser that signed up" : "the first browser to open it"}`,
	);
	console.log(
		`  Sign-in records:      ${binding.signInRecordsEnabled ? "kept for 90 days" : "off"}`,
	);
	console.log(`  Session expiry:       ${String(binding.sessionExpiry)}s`);
	console.log(
		`  Session refresh:      ${binding.sessionUpdateAge > 0 ? `every ${String(binding.sessionUpdateAge)}s` : "off"}`,
	);
	console.log(
		`  Max session age:      ${binding.sessionMaxLifetime === null ? "400 days (no lower cap)" : `${String(binding.sessionMaxLifetime)}s`}`,
	);
	console.log(
		`  Session cookie cache: ${binding.sessionCookieCacheMaxAge > 0 ? `${String(binding.sessionCookieCacheMaxAge)}s` : "off"}`,
	);
	console.log(`  Access token TTL:     ${String(binding.accessTokenTtl)}s`);
	for (const provider of binding.providers) {
		if (
			provider.audiences.length > 0 ||
			provider.authorizedParties.length > 0 ||
			provider.requireNonce
		) {
			console.log(
				`  Native ${provider.provider}:`.padEnd(24) +
					[
						provider.audiences.length > 0
							? `aud ${provider.audiences.join(",")}`
							: null,
						provider.authorizedParties.length > 0
							? `azp ${provider.authorizedParties.join(",")}`
							: null,
						provider.requireNonce ? "nonce required" : null,
					]
						.filter(Boolean)
						.join("; "),
			);
		}
	}
	console.log(`  Sender:               ${sender(binding)}`);
	console.log(
		`  Template overrides:   ${templates.length > 0 ? templates.join(", ") : "none"}`,
	);
}

export async function listAuthBindings(
	options: AuthListOptions,
): Promise<void> {
	try {
		const bindings = await fetchAuthBindings(options.org, options.project);
		if (options.json) {
			console.log(JSON.stringify(bindings, null, 2));
			return;
		}
		if (bindings.length === 0) {
			console.log(
				"No auth bindings found. One is created by the first deployment with 'auth' in ploy.yaml.",
			);
			return;
		}
		console.log("");
		console.log("Auth bindings");
		console.log("=============");
		for (const binding of bindings) {
			console.log("");
			printBinding(binding);
		}
		console.log("");
	} catch (error) {
		exitOnApiError(error, AUTH_HINTS);
	}
}

function isImportRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isImportBody(value: unknown): value is ImportAuthUsersBody {
	const nonempty = (item: unknown): item is string =>
		typeof item === "string" && item.trim().length > 0;
	if (
		!isImportRecord(value) ||
		Object.keys(value).some((key) => key !== "users") ||
		!Array.isArray(value.users)
	) {
		return false;
	}
	return value.users.every((user: unknown) => {
		if (!isImportRecord(user)) {
			return false;
		}
		const keys = [
			"id",
			"email",
			"emailVerified",
			"passwordHash",
			"passwordHashFormat",
			"identities",
		];
		return (
			Object.keys(user).every((key) => keys.includes(key)) &&
			nonempty(user.id) &&
			nonempty(user.email) &&
			typeof user.emailVerified === "boolean" &&
			(user.passwordHash === undefined || nonempty(user.passwordHash)) &&
			(user.passwordHashFormat === undefined ||
				user.passwordHashFormat === "ploy" ||
				user.passwordHashFormat === "better-auth") &&
			(user.identities === undefined ||
				(Array.isArray(user.identities) &&
					user.identities.every(
						(identity: unknown) =>
							isImportRecord(identity) &&
							Object.keys(identity).every((key) =>
								[
									"provider",
									"providerUserId",
									"email",
									"emailVerified",
								].includes(key),
							) &&
							nonempty(identity.provider) &&
							nonempty(identity.providerUserId) &&
							(identity.email === undefined || nonempty(identity.email)) &&
							(identity.emailVerified === undefined ||
								typeof identity.emailVerified === "boolean"),
					)))
		);
	});
}

export async function importAuthUsers(
	ref: string,
	options: AuthImportOptions,
): Promise<void> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(options.file, "utf8")) as unknown;
	} catch {
		console.error("Error: Could not read import file or parse valid JSON.");
		process.exit(1);
	}
	if (!isImportBody(parsed)) {
		console.error(
			"Error: Invalid import file shape. Expected {users: [{id, email, emailVerified, ...}]}.",
		);
		process.exit(1);
	}
	if (parsed.users.length < 1 || parsed.users.length > 100) {
		console.error(
			"Error: Import files must contain 1–100 users. Split larger imports into separate batches.",
		);
		process.exit(1);
	}
	let target: AuthBinding;
	try {
		target = await resolveAuthBinding(options.org, ref);
	} catch (error) {
		exitOnApiError(error, AUTH_HINTS);
	}
	// Never print API errors or response bodies: validation details may contain hashes.
	try {
		const client = await getApiClient();
		const { data, error } = await client.POST(
			"/orgs/{id}/auth-bindings/{authBindingId}/users/import",
			{
				params: { path: { id: options.org, authBindingId: target.id } },
				body: parsed,
			},
		);
		if (error || data === undefined) {
			throw new Error("Import failed");
		}
	} catch {
		console.error(
			"Error: Failed to import users. Check binding access, file contents, and existing user or identity conflicts.",
		);
		process.exit(1);
	}
	console.log(`Imported ${parsed.users.length} users.`);
}

async function readJsonFile(path: string): Promise<unknown> {
	let content: string;
	try {
		content = await readFile(path, "utf8");
	} catch {
		console.error(`Error: Could not read ${path}.`);
		process.exit(1);
	}
	try {
		return JSON.parse(content) as unknown;
	} catch {
		console.error(`Error: ${path} is not valid JSON.`);
		process.exit(1);
	}
}

export async function buildAuthBindingUpdate(
	orgId: string,
	options: AuthUpdateOptions,
): Promise<UpdateAuthBindingBody> {
	const body: UpdateAuthBindingBody = {
		allowSignups: options.allowSignups,
		requireName: options.requireName,
		allowPlusAddresses: options.allowPlusAddresses,
		blockDisposableEmails: options.blockDisposableEmails,
		blockAbusiveIps: options.blockAbusiveIps,
		blockedEmailDomains: options.blockedEmailDomains,
		allowedSignupEmails: options.allowedSignupEmails,
		passwordEnabled: options.password,
		passkeyEnabled: options.passkey,
		magicLinkEnabled: options.magicLink,
		emailCodeEnabled: options.emailCode,
		requireEmailVerification: options.requireEmailVerification,
		verificationLinkSameBrowser: options.verificationLinkSameBrowser,
		signInRecordsEnabled: options.signInRecords,
		signInRecordsConfirmation:
			options.signInRecords === false && options.yes ? "DELETE" : undefined,
		sessionExpiry: options.sessionExpiry,
		sessionUpdateAge: options.sessionUpdateAge,
		sessionMaxLifetime: options.sessionMaxLifetime,
		sessionCookieCacheMaxAge: options.sessionCookieCache,
		accessTokenTtl: options.accessTokenTtl,
		emailFromLocalPart: options.emailFromLocalPart,
	};
	const native = {
		audiences: options.audience,
		authorizedParties: options.authorizedParty,
		requireNonce: options.requireNonce,
	};
	if (Object.values(native).some((value) => value !== undefined)) {
		if (!options.provider) {
			throw new Error(
				"Pass --provider google or --provider apple with --audience, --authorized-party or --require-nonce",
			);
		}
		body.providers = { [options.provider]: native };
	}
	if (options.displayName !== undefined) {
		body.displayName = options.displayName || null;
	}
	if (options.emailFromName !== undefined) {
		body.emailFromName = options.emailFromName.trim() || null;
	}
	if (options.emailDomain !== undefined) {
		body.emailDomainId =
			options.emailDomain === "none"
				? null
				: (await resolveEmailDomain(orgId, options.emailDomain)).id;
	}
	if (options.templates !== undefined) {
		body.emailTemplates = (await readJsonFile(
			options.templates,
		)) as UpdateAuthBindingBody["emailTemplates"];
	}
	return Object.fromEntries(
		Object.entries(body).filter(([, value]) => value !== undefined),
	) as UpdateAuthBindingBody;
}

export async function updateAuthBinding(
	ref: string,
	options: AuthUpdateOptions,
): Promise<void> {
	if (options.signInRecords === false && !options.yes) {
		console.error(
			"Error: Turning off sign-in records deletes them. Re-run with --yes to confirm.",
		);
		process.exit(1);
	}
	try {
		const target = await resolveAuthBinding(options.org, ref);
		const body = await buildAuthBindingUpdate(options.org, options);
		if (Object.keys(body).length === 0) {
			console.error(
				"Error: Nothing to change. Pass at least one setting; see 'ploy api auth update --help'.",
			);
			process.exit(1);
		}
		const client = await getApiClient();
		const { authBinding } = await requireData<UpdateAuthBindingResponse>(
			client.PATCH("/orgs/{id}/auth-bindings/{authBindingId}", {
				params: { path: { id: options.org, authBindingId: target.id } },
				body,
			}),
			"Failed to update auth settings",
		);
		if (options.json) {
			console.log(JSON.stringify(authBinding, null, 2));
			return;
		}
		console.log("Auth settings updated.");
		console.log("");
		printBinding(authBinding);
	} catch (error) {
		exitOnApiError(error, AUTH_HINTS);
	}
}

export async function previewAuthEmail(
	ref: string,
	options: AuthEmailPreviewOptions,
): Promise<void> {
	try {
		const target = await resolveAuthBinding(options.org, ref);
		const template =
			options.template === undefined
				? undefined
				: ((await readJsonFile(
						options.template,
					)) as EmailPreviewBody["template"]);
		const client = await getApiClient();
		const preview = await requireData<EmailPreviewResponse>(
			client.POST("/orgs/{id}/auth-bindings/{authBindingId}/email-preview", {
				params: { path: { id: options.org, authBindingId: target.id } },
				body: { kind: options.kind, template },
			}),
			"Failed to render the email",
		);
		if (options.json) {
			console.log(JSON.stringify(preview, null, 2));
			return;
		}
		console.log(`Subject: ${preview.subject}`);
		console.log("");
		console.log(options.html ? preview.html : preview.text);
	} catch (error) {
		exitOnApiError(error, AUTH_HINTS);
	}
}
