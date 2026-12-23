import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { getFileStorageName, getWorkflowName } from "@/config/ploy-config.js";

import {
	AUTH_SESSION_DEFAULTS,
	AUTH_VERIFICATION_LINK_SIGN_IN_MODES,
	authSessionSettingsError,
	validateFsKey,
	type FsObjectStore,
	emailPatternMatches,
	normalizeAuthEmailTemplates,
	authSessionUpdateAge,
} from "@meetploy/shared";
import { normalizeCookieDomain } from "@meetploy/tools/auth";

import {
	EMULATOR_AUTH_TABLE_NAMES,
	emulatorCookieDomainError,
	parseEmulatorEmailTemplates,
} from "./auth-service.js";
import { triggerScheduledHandler } from "./cron-service.js";
import { executeStatement } from "./db-service.js";
import {
	clearEmulatorEmails,
	getEmulatorEmail,
	listEmulatorEmails,
	relayTestReply,
	sendTestInboundEmail,
} from "./email-service.js";

import type { PloyConfig } from "@/config/ploy-config.js";
import type { DatabaseManager } from "@/utils/sqlite.js";
import type { SandboxManager } from "@meetploy/sandbox-core";
import type { AuthVerificationLinkSignIn } from "@meetploy/shared";
import type { Hono } from "hono";

export interface DashboardWorkspaceProject {
	name: string;
	dir: string;
	config: PloyConfig;
	workerUrl?: string;
	/**
	 * Target for cron triggers and test emails when the project has no
	 * dispatchable worker URL — a Next.js app receives them on its
	 * /ploy-handler route.
	 */
	cronWorkerUrl?: string;
}

export interface DashboardRoutesOptions {
	workspace?: DashboardWorkspaceProject[];
	/** File Storage objects by storage name, for downloads. */
	fileStore?: (fsName: string) => FsObjectStore;
	workerUrl?: string;
	/**
	 * Next.js /ploy-handler route: preferred over `workerUrl` for cron
	 * triggers, and the fallback for test emails.
	 */
	cronWorkerUrl?: string;
	/** Shared sandbox manager, used to expose live sandbox insights. */
	sandboxManager?: SandboxManager;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Look for dashboard-dist in various locations depending on how the code is run
function findDashboardDistPath(): string | null {
	const possiblePaths = [
		join(__dirname, "dashboard-dist"), // Bundled CLI: dist/dashboard-dist (same dir as bundle)
		join(__dirname, "..", "dashboard-dist"), // Emulator module: dist/services/../dashboard-dist
		join(__dirname, "..", "..", "src", "dashboard-dist"), // Emulator dev: src/dashboard-dist
	];

	for (const p of possiblePaths) {
		if (existsSync(p)) {
			return p;
		}
	}

	return null;
}

// MIME type mapping
const MIME_TYPES: Record<string, string> = {
	".html": "text/html",
	".js": "application/javascript",
	".css": "text/css",
	".json": "application/json",
	".png": "image/png",
	".jpg": "image/jpeg",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
};

function getMimeType(filePath: string): string {
	const ext = filePath.substring(filePath.lastIndexOf("."));
	return MIME_TYPES[ext] || "application/octet-stream";
}

interface StoredStepIoPayload {
	__ployStepIo: true;
	input?: unknown;
	output?: unknown;
	retryAttempts?: StoredStepRetryAttempt[];
}

interface StoredStepRetryAttempt {
	attempt: number;
	errorMessage: string;
	durationMs: number | null;
}

function isStoredStepIoPayload(value: unknown): value is StoredStepIoPayload {
	return (
		typeof value === "object" &&
		value !== null &&
		"__ployStepIo" in value &&
		(value as { __ployStepIo?: unknown }).__ployStepIo === true
	);
}

function extractStepInput(value: unknown): unknown {
	if (!isStoredStepIoPayload(value)) {
		return null;
	}

	return value.input ?? null;
}

function extractStepOutput(value: unknown): unknown {
	if (!isStoredStepIoPayload(value)) {
		return value ?? null;
	}

	return value.output ?? null;
}

function extractStepRetryAttempts(value: unknown): StoredStepRetryAttempt[] {
	if (!isStoredStepIoPayload(value) || !Array.isArray(value.retryAttempts)) {
		return [];
	}

	const retryAttempts: StoredStepRetryAttempt[] = [];

	for (const entry of value.retryAttempts) {
		if (
			typeof entry !== "object" ||
			entry === null ||
			typeof entry.attempt !== "number" ||
			typeof entry.errorMessage !== "string"
		) {
			continue;
		}

		retryAttempts.push({
			attempt: entry.attempt,
			errorMessage: entry.errorMessage,
			durationMs:
				typeof entry.durationMs === "number" ? entry.durationMs : null,
		});
	}

	return retryAttempts;
}

interface EmulatorAuthSettingsRow {
	session_token_expiry: number;
	session_update_age: number;
	session_max_lifetime: number | null;
	session_cookie_cache_max_age: number;
	allow_signups: number;
	require_email_verification: number;
	verification_link_sign_in: AuthVerificationLinkSignIn;
	require_name: number;
	email_templates: string | null;
	cookie_domain: string | null;
}

function serializeEmulatorAuthSettings(settings: EmulatorAuthSettingsRow) {
	return {
		sessionTokenExpiry: settings.session_token_expiry,
		sessionUpdateAge: settings.session_update_age,
		sessionMaxLifetime: settings.session_max_lifetime,
		sessionCookieCacheMaxAge: settings.session_cookie_cache_max_age,
		allowSignups: settings.allow_signups === 1,
		requireEmailVerification: settings.require_email_verification === 1,
		verificationLinkSignIn: settings.verification_link_sign_in,
		requireName: settings.require_name === 1,
		emailTemplates: parseEmulatorEmailTemplates(settings.email_templates),
		cookieDomain: settings.cookie_domain,
	};
}

function projectBindings(p: DashboardWorkspaceProject) {
	return {
		db: p.config.db,
		queue: p.config.queue,
		state: p.config.state,
		cache: p.config.cache,
		fs: p.config.fs,
		workflow: p.config.workflow,
		cron: p.config.cron,
		timer: p.config.timer,
		sandbox: p.config.sandbox,
		auth: p.config.auth,
		email: p.config.email,
	};
}

export function createDashboardRoutes(
	app: Hono,
	dbManager: DatabaseManager,
	config: PloyConfig,
	options: DashboardRoutesOptions = {},
): void {
	const dashboardDistPath = findDashboardDistPath();
	const hasDashboard = dashboardDistPath !== null;
	const workspace = options.workspace;

	function resolveWorkerUrl(bindingName: string): string | null {
		if (workspace) {
			const project = workspace.find(
				(p) => p.config.cron && bindingName in p.config.cron,
			);
			const projectUrl = project?.cronWorkerUrl ?? project?.workerUrl;
			if (projectUrl) {
				return projectUrl;
			}
		}
		return options.cronWorkerUrl ?? options.workerUrl ?? null;
	}

	// Helper to get the resource name (database ID) from a binding name
	// The config maps binding names (e.g., "DB") to resource names (e.g., "default")
	function getDbResourceName(bindingName: string): string | null {
		return config.db?.[bindingName] ?? null;
	}

	// API: Get config (bindings) — back-compat single-project view.
	// In workspace mode this returns the merged binding union; per-project
	// detail is available at /api/projects.
	app.get("/api/config", (c) => {
		return c.json({
			db: config.db,
			queue: config.queue,
			state: config.state,
			cache: config.cache,
			fs: config.fs,
			workflow: config.workflow,
			cron: config.cron,
			timer: config.timer,
			sandbox: config.sandbox,
			auth: config.auth,
			email: config.email,
		});
	});

	// API: Live sandbox insights (only when a sandbox manager is wired up).
	if (options.sandboxManager) {
		const sandboxManager = options.sandboxManager;
		app.get("/api/sandboxes", async (c) => {
			return c.json({ sandboxes: await sandboxManager.list() });
		});
	}

	// API: List workspace projects (empty list when running in single-project mode).
	app.get("/api/projects", (c) => {
		return c.json({
			projects: (workspace ?? []).map((p) => ({
				name: p.name,
				dir: p.dir,
				workerUrl: p.workerUrl ?? null,
				bindings: projectBindings(p),
			})),
		});
	});

	app.get("/api/projects/:project/config", (c) => {
		const projectName = c.req.param("project");
		const project = workspace?.find((p) => p.name === projectName);
		if (!project) {
			return c.json({ error: `Project '${projectName}' not found` }, 404);
		}
		return c.json(projectBindings(project));
	});

	// Local inbox: auth and worker emails are captured here instead of being sent.
	if (config.auth || config.email) {
		app.get("/api/auth/emails", (c) => {
			return c.json({ emails: listEmulatorEmails(dbManager.emulatorDb) });
		});

		app.get("/api/auth/emails/:id", (c) => {
			const email = getEmulatorEmail(dbManager.emulatorDb, c.req.param("id"));
			return email
				? c.json({ email })
				: c.json({ error: "Email not found" }, 404);
		});

		app.delete("/api/auth/emails", (c) => {
			clearEmulatorEmails(dbManager.emulatorDb);
			return c.json({ success: true });
		});
	}

	// Send a test email to the worker's email() handler.
	if (config.email) {
		app.post("/api/email/test", async (c) => {
			const body = (await c.req.json().catch(() => null)) as {
				from?: unknown;
				to?: unknown;
				subject?: unknown;
				text?: unknown;
			} | null;
			const field = (value: unknown) =>
				typeof value === "string" ? value.trim() : "";
			const input = {
				from: field(body?.from),
				to: field(body?.to),
				subject: field(body?.subject),
				text: typeof body?.text === "string" ? body.text : "",
			};
			if (!input.from || !input.to) {
				return c.json({ error: "From and To are required" }, 400);
			}
			const relayed = relayTestReply(dbManager.emulatorDb, input);
			if (relayed) {
				return c.json(relayed);
			}
			const project = workspace?.find((p) =>
				p.config.email?.receive?.some((pattern) =>
					emailPatternMatches(pattern.toLowerCase(), input.to),
				),
			);
			// A Next.js app has no worker URL; its /ploy-handler route runs
			// the email() handler instead.
			const workerUrl =
				project?.workerUrl ??
				project?.cronWorkerUrl ??
				options.workerUrl ??
				options.cronWorkerUrl;
			if (!workerUrl) {
				return c.json({ error: "Worker URL not configured" }, 500);
			}
			return c.json(await sendTestInboundEmail(workerUrl, input));
		});
	}

	// Auth Database API routes (uses emulatorDb for auth tables)
	if (config.auth) {
		app.get("/api/auth/tables", (c) => {
			try {
				const db = dbManager.emulatorDb;
				// Only return auth-related tables
				const tables = db
					.prepare(
						`SELECT name FROM sqlite_master
						 WHERE type='table' AND name IN (${EMULATOR_AUTH_TABLE_NAMES.map(() => "?").join(", ")})
						 ORDER BY name`,
					)
					.all(...EMULATOR_AUTH_TABLE_NAMES) as Array<{ name: string }>;

				return c.json({ tables });
			} catch (err) {
				return c.json(
					{ error: err instanceof Error ? err.message : String(err) },
					500,
				);
			}
		});

		app.get("/api/auth/tables/:tableName", (c) => {
			const tableName = c.req.param("tableName");

			// Only allow auth tables
			if (!EMULATOR_AUTH_TABLE_NAMES.includes(tableName)) {
				return c.json({ error: "Table not found" }, 404);
			}

			const limit = parseInt(c.req.query("limit") ?? "50", 10);
			const offset = parseInt(c.req.query("offset") ?? "0", 10);

			try {
				const db = dbManager.emulatorDb;

				// Get columns
				const columnsResult = db
					.prepare(`PRAGMA table_info("${tableName}")`)
					.all() as Array<{ name: string }>;
				const columns = columnsResult.map((col) => col.name);

				// Get total count
				const countResult = db
					.prepare(`SELECT COUNT(*) as count FROM "${tableName}"`)
					.get() as { count: number };
				const total = countResult.count;

				// Get data (hide sensitive fields for auth_users)
				let data: Record<string, unknown>[];
				if (tableName === "auth_users") {
					// Don't expose password_hash
					data = db
						.prepare(
							`SELECT id, email, email_verified, created_at, updated_at, metadata FROM "${tableName}" LIMIT ? OFFSET ?`,
						)
						.all(limit, offset) as Record<string, unknown>[];
				} else {
					data = db
						.prepare(`SELECT * FROM "${tableName}" LIMIT ? OFFSET ?`)
						.all(limit, offset) as Record<string, unknown>[];
				}

				// Filter out password_hash from columns for auth_users
				const visibleColumns =
					tableName === "auth_users"
						? columns.filter((c) => c !== "password_hash")
						: columns;

				return c.json({ data, columns: visibleColumns, total });
			} catch (err) {
				return c.json(
					{ error: err instanceof Error ? err.message : String(err) },
					500,
				);
			}
		});

		app.get("/api/auth/schema", (c) => {
			try {
				const db = dbManager.emulatorDb;

				const tables = EMULATOR_AUTH_TABLE_NAMES.map((tableName) => {
					const columnsResult = db
						.prepare(`PRAGMA table_info("${tableName}")`)
						.all() as Array<{
						name: string;
						type: string;
						notnull: number;
						pk: number;
					}>;

					// Filter out password_hash for auth_users display
					const visibleColumns =
						tableName === "auth_users"
							? columnsResult.filter((col) => col.name !== "password_hash")
							: columnsResult;

					return {
						name: tableName,
						columns: visibleColumns.map((col) => ({
							name: col.name,
							type: col.type,
							notNull: col.notnull === 1,
							primaryKey: col.pk === 1,
						})),
					};
				});

				return c.json({ tables });
			} catch (err) {
				return c.json(
					{ error: err instanceof Error ? err.message : String(err) },
					500,
				);
			}
		});

		app.post("/api/auth/query", async (c) => {
			const body: { query: string } = await c.req.json();
			const { query } = body;

			if (!query) {
				return c.json({ error: "Query is required" }, 400);
			}

			// Only allow SELECT queries on auth tables for safety
			const normalizedQuery = query.trim().toUpperCase();
			if (!normalizedQuery.startsWith("SELECT")) {
				return c.json(
					{ error: "Only SELECT queries are allowed on auth tables" },
					400,
				);
			}

			// Check that query only references auth tables
			const hasDisallowedTable = !EMULATOR_AUTH_TABLE_NAMES.some(
				(table) =>
					query.toLowerCase().includes(`from ${table}`) ||
					query.toLowerCase().includes(`join ${table}`),
			);

			if (hasDisallowedTable) {
				return c.json(
					{
						error: `Query must reference auth tables (${EMULATOR_AUTH_TABLE_NAMES.join(", ")})`,
					},
					400,
				);
			}

			try {
				const db = dbManager.emulatorDb;
				const startTime = Date.now();
				const stmt = db.prepare(query);
				const results = stmt.all() as Record<string, unknown>[];

				// Remove password_hash from results if present
				const sanitizedResults = results.map((row) => {
					const { password_hash: _, ...rest } = row;
					return rest;
				});

				const duration = Date.now() - startTime;
				return c.json({
					results: sanitizedResults,
					success: true,
					meta: {
						duration,
						rows_read: results.length,
						rows_written: 0,
					},
				});
			} catch (err) {
				return c.json(
					{
						results: [],
						success: false,
						error: err instanceof Error ? err.message : String(err),
						meta: { duration: 0, rows_read: 0, rows_written: 0 },
					},
					400,
				);
			}
		});

		// Auth settings API
		app.get("/api/auth/settings", (c) => {
			try {
				const db = dbManager.emulatorDb;
				const settings = db
					.prepare("SELECT * FROM auth_settings WHERE id = 1")
					.get() as EmulatorAuthSettingsRow | undefined;

				if (!settings) {
					return c.json({
						sessionTokenExpiry: AUTH_SESSION_DEFAULTS.expiry,
						sessionUpdateAge: AUTH_SESSION_DEFAULTS.updateAge,
						sessionMaxLifetime: null,
						sessionCookieCacheMaxAge: AUTH_SESSION_DEFAULTS.cookieCacheMaxAge,
						allowSignups: true,
						requireEmailVerification: true,
						verificationLinkSignIn: "any_browser",
						requireName: false,
						emailTemplates: null,
						cookieDomain: null,
					});
				}

				return c.json(serializeEmulatorAuthSettings(settings));
			} catch (err) {
				return c.json(
					{ error: err instanceof Error ? err.message : String(err) },
					500,
				);
			}
		});

		app.patch("/api/auth/settings", async (c) => {
			try {
				const body: {
					sessionTokenExpiry?: number;
					sessionUpdateAge?: number;
					sessionMaxLifetime?: number | null;
					sessionCookieCacheMaxAge?: number;
					allowSignups?: boolean;
					requireEmailVerification?: boolean;
					verificationLinkSignIn?: AuthVerificationLinkSignIn;
					requireName?: boolean;
					emailTemplates?: unknown;
					cookieDomain?: string | null;
				} = await c.req.json();

				const db = dbManager.emulatorDb;
				const current = db
					.prepare("SELECT * FROM auth_settings WHERE id = 1")
					.get() as EmulatorAuthSettingsRow | undefined;
				if (body.sessionUpdateAge === undefined) {
					body.sessionUpdateAge = authSessionUpdateAge({
						sessionExpiry:
							body.sessionTokenExpiry ??
							current?.session_token_expiry ??
							AUTH_SESSION_DEFAULTS.expiry,
						sessionUpdateAge: current?.session_update_age,
					});
				}
				const sessionError = authSessionSettingsError({
					sessionExpiry:
						body.sessionTokenExpiry ??
						current?.session_token_expiry ??
						AUTH_SESSION_DEFAULTS.expiry,
					sessionUpdateAge:
						body.sessionUpdateAge ??
						current?.session_update_age ??
						AUTH_SESSION_DEFAULTS.updateAge,
					sessionMaxLifetime:
						body.sessionMaxLifetime === undefined
							? (current?.session_max_lifetime ?? null)
							: body.sessionMaxLifetime,
					sessionCookieCacheMaxAge:
						body.sessionCookieCacheMaxAge ??
						current?.session_cookie_cache_max_age ??
						AUTH_SESSION_DEFAULTS.cookieCacheMaxAge,
				});
				if (sessionError) {
					return c.json({ error: sessionError }, 400);
				}

				// Build update query dynamically based on provided fields
				const updates: string[] = [];
				const values: (number | string | null)[] = [];

				if (body.sessionTokenExpiry !== undefined) {
					updates.push("session_token_expiry = ?");
					values.push(body.sessionTokenExpiry);
				}
				if (body.sessionUpdateAge !== undefined) {
					updates.push("session_update_age = ?");
					values.push(body.sessionUpdateAge);
				}
				if (body.sessionMaxLifetime !== undefined) {
					updates.push("session_max_lifetime = ?");
					values.push(body.sessionMaxLifetime);
				}
				if (body.sessionCookieCacheMaxAge !== undefined) {
					updates.push("session_cookie_cache_max_age = ?");
					values.push(body.sessionCookieCacheMaxAge);
				}
				if (body.allowSignups !== undefined) {
					updates.push("allow_signups = ?");
					values.push(body.allowSignups ? 1 : 0);
				}
				if (body.requireEmailVerification !== undefined) {
					updates.push("require_email_verification = ?");
					values.push(body.requireEmailVerification ? 1 : 0);
				}
				if (body.verificationLinkSignIn !== undefined) {
					if (
						!AUTH_VERIFICATION_LINK_SIGN_IN_MODES.includes(
							body.verificationLinkSignIn,
						)
					) {
						return c.json({ error: "Invalid verification link sign-in" }, 400);
					}
					updates.push("verification_link_sign_in = ?");
					values.push(body.verificationLinkSignIn);
				}
				if (body.requireName !== undefined) {
					updates.push("require_name = ?");
					values.push(body.requireName ? 1 : 0);
				}
				if (body.emailTemplates !== undefined) {
					const templates = normalizeAuthEmailTemplates(body.emailTemplates);
					updates.push("email_templates = ?");
					values.push(templates ? JSON.stringify(templates) : null);
				}
				if (body.cookieDomain !== undefined) {
					const cookieDomain = body.cookieDomain
						? normalizeCookieDomain(body.cookieDomain)
						: null;
					const cookieDomainError =
						cookieDomain && emulatorCookieDomainError(cookieDomain);
					if (cookieDomainError) {
						return c.json({ error: cookieDomainError }, 400);
					}
					updates.push("cookie_domain = ?");
					values.push(cookieDomain);
				}

				if (updates.length > 0) {
					updates.push("updated_at = strftime('%s', 'now')");
					const sql = `UPDATE auth_settings SET ${updates.join(", ")} WHERE id = 1`;
					db.prepare(sql).run(...values);
				}

				const settings = db
					.prepare("SELECT * FROM auth_settings WHERE id = 1")
					.get() as EmulatorAuthSettingsRow;

				return c.json(serializeEmulatorAuthSettings(settings));
			} catch (err) {
				return c.json(
					{ error: err instanceof Error ? err.message : String(err) },
					500,
				);
			}
		});
	}

	// Database API routes
	app.post("/api/db/:binding/query", async (c) => {
		const binding = c.req.param("binding");
		const resourceName = getDbResourceName(binding);

		if (!resourceName) {
			return c.json({ error: `Database binding '${binding}' not found` }, 404);
		}

		const body: { query: string } = await c.req.json();
		const { query } = body;

		if (!query) {
			return c.json({ error: "Query is required" }, 400);
		}

		try {
			const db = dbManager.getDatabase(resourceName);
			const startTime = Date.now();
			const result = executeStatement(db, query);
			result.meta.duration = Date.now() - startTime;
			return c.json(result);
		} catch (err) {
			return c.json(
				{
					results: [],
					success: false,
					error: err instanceof Error ? err.message : String(err),
					meta: { duration: 0, rows_read: 0, rows_written: 0 },
				},
				400,
			);
		}
	});

	app.get("/api/db/:binding/tables", (c) => {
		const binding = c.req.param("binding");
		const resourceName = getDbResourceName(binding);

		if (!resourceName) {
			return c.json({ error: `Database binding '${binding}' not found` }, 404);
		}

		try {
			const db = dbManager.getDatabase(resourceName);
			const tables = db
				.prepare(
					`SELECT name FROM sqlite_master
					 WHERE type='table' AND name NOT LIKE 'sqlite_%'
					 ORDER BY name`,
				)
				.all() as Array<{ name: string }>;

			return c.json({ tables });
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	});

	app.get("/api/db/:binding/tables/:tableName", (c) => {
		const binding = c.req.param("binding");
		const resourceName = getDbResourceName(binding);

		if (!resourceName) {
			return c.json({ error: `Database binding '${binding}' not found` }, 404);
		}

		const tableName = c.req.param("tableName");
		const limit = parseInt(c.req.query("limit") ?? "50", 10);
		const offset = parseInt(c.req.query("offset") ?? "0", 10);

		try {
			const db = dbManager.getDatabase(resourceName);

			// Get columns
			const columnsResult = db
				.prepare(`PRAGMA table_info("${tableName}")`)
				.all() as Array<{
				name: string;
			}>;
			const columns = columnsResult.map((col) => col.name);

			// Get total count
			const countResult = db
				.prepare(`SELECT COUNT(*) as count FROM "${tableName}"`)
				.get() as { count: number };
			const total = countResult.count;

			// Get data
			const data = db
				.prepare(`SELECT * FROM "${tableName}" LIMIT ? OFFSET ?`)
				.all(limit, offset) as Record<string, unknown>[];

			return c.json({ data, columns, total });
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	});

	app.get("/api/db/:binding/schema", (c) => {
		const binding = c.req.param("binding");
		const resourceName = getDbResourceName(binding);

		if (!resourceName) {
			return c.json({ error: `Database binding '${binding}' not found` }, 404);
		}

		try {
			const db = dbManager.getDatabase(resourceName);

			// Get all tables
			const tablesResult = db
				.prepare(
					`SELECT name FROM sqlite_master
					 WHERE type='table' AND name NOT LIKE 'sqlite_%'
					 ORDER BY name`,
				)
				.all() as Array<{ name: string }>;

			const tables = tablesResult.map((table) => {
				const columnsResult = db
					.prepare(`PRAGMA table_info("${table.name}")`)
					.all() as Array<{
					name: string;
					type: string;
					notnull: number;
					pk: number;
				}>;

				return {
					name: table.name,
					columns: columnsResult.map((col) => ({
						name: col.name,
						type: col.type,
						notNull: col.notnull === 1,
						primaryKey: col.pk === 1,
					})),
				};
			});

			return c.json({ tables });
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	});

	// Queue API routes
	app.get("/api/queue/:binding/metrics", (c) => {
		const binding = c.req.param("binding");
		const queueName = config.queue?.[binding];

		if (!queueName) {
			return c.json({ error: "Queue not found" }, 404);
		}

		try {
			const db = dbManager.emulatorDb;

			const metrics = {
				pending: 0,
				processing: 0,
				acknowledged: 0,
				failed: 0,
				deadLetter: 0,
			};

			const statusCounts = db
				.prepare(
					`SELECT status, COUNT(*) as count
					 FROM queue_messages
					 WHERE queue_name = ?
					 GROUP BY status`,
				)
				.all(queueName) as Array<{ status: string; count: number }>;

			for (const row of statusCounts) {
				if (row.status === "pending") {
					metrics.pending = row.count;
				} else if (row.status === "processing") {
					metrics.processing = row.count;
				} else if (row.status === "acknowledged") {
					metrics.acknowledged = row.count;
				} else if (row.status === "failed") {
					metrics.failed = row.count;
				} else if (row.status === "dead_letter") {
					metrics.deadLetter = row.count;
				}
			}

			return c.json({ metrics });
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	});

	app.get("/api/queue/:binding/messages", (c) => {
		const binding = c.req.param("binding");
		const queueName = config.queue?.[binding];
		const limit = parseInt(c.req.query("limit") ?? "10", 10);

		if (!queueName) {
			return c.json({ error: "Queue not found" }, 404);
		}

		try {
			const db = dbManager.emulatorDb;

			const messages = db
				.prepare(
					`SELECT id, status, payload, attempt, last_error, created_at
					 FROM queue_messages
					 WHERE queue_name = ?
					 ORDER BY created_at DESC
					 LIMIT ?`,
				)
				.all(queueName, limit) as Array<{
				id: string;
				status: string;
				payload: string;
				attempt: number;
				last_error: string | null;
				created_at: number;
			}>;

			return c.json({
				messages: messages.map((m) => ({
					id: m.id,
					status: m.status.toUpperCase(),
					payload: JSON.parse(m.payload) as unknown,
					attempt: m.attempt,
					lastError: m.last_error,
					createdAt: new Date(m.created_at * 1000).toISOString(),
				})),
			});
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	});

	// State API routes
	app.get("/api/state/:binding/entries", (c) => {
		const binding = c.req.param("binding");
		const stateName = config.state?.[binding];
		const limit = parseInt(c.req.query("limit") ?? "20", 10);
		const offset = parseInt(c.req.query("offset") ?? "0", 10);
		const search = c.req.query("search") ?? "";

		if (!stateName) {
			return c.json({ error: "State binding not found" }, 404);
		}

		try {
			const db = dbManager.emulatorDb;
			const fetchLimit = limit + 1;

			const entries = search
				? (db
						.prepare(
							`SELECT key, value
						 FROM state_entries
						 WHERE state_name = ? AND key LIKE ?
						 ORDER BY key ASC
						 LIMIT ? OFFSET ?`,
						)
						.all(stateName, `%${search}%`, fetchLimit, offset) as Array<{
						key: string;
						value: string;
					}>)
				: (db
						.prepare(
							`SELECT key, value
					 FROM state_entries
					 WHERE state_name = ?
					 ORDER BY key ASC
					 LIMIT ? OFFSET ?`,
						)
						.all(stateName, fetchLimit, offset) as Array<{
						key: string;
						value: string;
					}>);

			const hasMore = entries.length > limit;

			return c.json({
				entries: entries.slice(0, limit),
				hasMore,
				limit,
				offset,
			});
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	});

	app.get("/api/cache/:binding/entries", (c) => {
		const binding = c.req.param("binding");
		const cacheName = config.cache?.[binding];
		const limit = parseInt(c.req.query("limit") ?? "20", 10);
		const offset = parseInt(c.req.query("offset") ?? "0", 10);
		const search = c.req.query("search") ?? "";

		if (!cacheName) {
			return c.json({ error: "Cache binding not found" }, 404);
		}

		try {
			const db = dbManager.emulatorDb;
			const now = Math.floor(Date.now() / 1000);
			const fetchLimit = limit + 1;

			const entries = search
				? (db
						.prepare(
							`SELECT key, value, expires_at
						 FROM cache_entries
						 WHERE cache_name = ? AND key LIKE ?
						   AND (expires_at = 0 OR expires_at > ?)
						 ORDER BY key ASC
						 LIMIT ? OFFSET ?`,
						)
						.all(cacheName, `%${search}%`, now, fetchLimit, offset) as Array<{
						key: string;
						value: string;
						expires_at: number;
					}>)
				: (db
						.prepare(
							`SELECT key, value, expires_at
					 FROM cache_entries
					 WHERE cache_name = ?
					   AND (expires_at = 0 OR expires_at > ?)
					 ORDER BY key ASC
					 LIMIT ? OFFSET ?`,
						)
						.all(cacheName, now, fetchLimit, offset) as Array<{
						key: string;
						value: string;
						expires_at: number;
					}>);

			const hasMore = entries.length > limit;

			return c.json({
				entries: entries.slice(0, limit).map((entry) => ({
					key: entry.key,
					value: entry.value,
					expiresAt: entry.expires_at === 0 ? null : entry.expires_at,
				})),
				hasMore,
				limit,
				offset,
			});
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	});

	// Workflow API routes
	app.get("/api/workflow/:binding/executions", (c) => {
		const binding = c.req.param("binding");
		const workflowConfig = config.workflow?.[binding];
		const limit = Math.min(
			Math.max(1, parseInt(c.req.query("limit") ?? "20", 10)),
			100,
		);
		const offset = Math.max(0, parseInt(c.req.query("offset") ?? "0", 10));
		const statusFilter = c.req.query("status")?.toLowerCase() ?? null;
		// since: duration string "1h", "24h", "7d", "30m" etc. or raw seconds
		const sinceRaw = c.req.query("since") ?? null;

		if (!workflowConfig) {
			return c.json({ error: "Workflow not found" }, 404);
		}

		const validStatuses = new Set([
			"pending",
			"running",
			"completed",
			"failed",
			"cancelled",
		]);

		try {
			const db = dbManager.emulatorDb;
			const workflowName = getWorkflowName(workflowConfig);

			// Resolve the `since` param to a unix timestamp (seconds)
			let sinceTs: number | null = null;
			if (sinceRaw) {
				const match = sinceRaw.match(/^(\d+)(s|m|h|d)?$/);
				if (match) {
					const val = parseInt(match[1], 10);
					const unit = match[2] ?? "s";
					const multipliers: Record<string, number> = {
						s: 1,
						m: 60,
						h: 3600,
						d: 86400,
					};
					sinceTs =
						Math.floor(Date.now() / 1000) - val * (multipliers[unit] ?? 1);
				}
			}

			// Build WHERE clause dynamically
			const conditions: string[] = ["e.workflow_name = ?"];
			const queryArgs: (string | number)[] = [workflowName];

			if (statusFilter && validStatuses.has(statusFilter)) {
				conditions.push("e.status = ?");
				queryArgs.push(statusFilter);
			}

			if (sinceTs !== null) {
				conditions.push("e.created_at >= ?");
				queryArgs.push(sinceTs);
			}

			const where = conditions.join(" AND ");

			const countRow = db
				.prepare(
					`SELECT COUNT(*) as count FROM workflow_executions e WHERE ${where}`,
				)
				.get(...queryArgs) as { count: number };

			const executions = db
				.prepare(
					`SELECT
						e.id,
						e.workflow_name,
						e.status,
						e.error,
						e.started_at,
						e.completed_at,
						e.created_at,
						e.resume_at,
						(SELECT COUNT(*) FROM workflow_steps WHERE execution_id = e.id) as steps_count,
						(SELECT COUNT(*) FROM workflow_steps WHERE execution_id = e.id AND status = 'completed') as steps_completed
					 FROM workflow_executions e
					 WHERE ${where}
					 ORDER BY e.created_at DESC
					 LIMIT ? OFFSET ?`,
				)
				.all(...queryArgs, limit, offset) as Array<{
				id: string;
				workflow_name: string;
				status: string;
				error: string | null;
				started_at: number | null;
				completed_at: number | null;
				created_at: number;
				resume_at: number | null;
				steps_count: number;
				steps_completed: number;
			}>;

			return c.json({
				executions: executions.map((e) => ({
					id: e.id,
					status: e.status.toUpperCase(),
					startedAt: e.started_at
						? new Date(e.started_at * 1000).toISOString()
						: null,
					completedAt: e.completed_at
						? new Date(e.completed_at * 1000).toISOString()
						: null,
					durationMs:
						e.started_at && e.completed_at
							? (e.completed_at - e.started_at) * 1000
							: null,
					stepsCount: e.steps_count,
					stepsCompleted: e.steps_completed,
					resumeAt: e.resume_at ? new Date(e.resume_at).toISOString() : null,
					errorMessage: e.error,
					createdAt: new Date(e.created_at * 1000).toISOString(),
				})),
				total: countRow.count,
				limit,
				offset,
			});
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	});

	app.get("/api/workflow/:binding/executions/:executionId", (c) => {
		const binding = c.req.param("binding");
		const executionId = c.req.param("executionId");
		const workflowConfig = config.workflow?.[binding];

		if (!workflowConfig) {
			return c.json({ error: "Workflow not found" }, 404);
		}

		try {
			const db = dbManager.emulatorDb;

			const execution = db
				.prepare(
					`SELECT id, workflow_name, status, input, output, error, started_at, completed_at, created_at, resume_at
					 FROM workflow_executions
					 WHERE id = ?`,
				)
				.get(executionId) as
				| {
						id: string;
						workflow_name: string;
						status: string;
						input: string | null;
						output: string | null;
						error: string | null;
						started_at: number | null;
						completed_at: number | null;
						created_at: number;
						resume_at: number | null;
				  }
				| undefined;

			if (!execution) {
				return c.json({ error: "Execution not found" }, 404);
			}

			const steps = db
				.prepare(
					`SELECT id, step_name, step_index, status, output, error, duration_ms,
					 attempt,
					 max_retries,
					 created_at
					 FROM workflow_steps
					 WHERE execution_id = ?
					 ORDER BY step_index`,
				)
				.all(executionId) as Array<{
				id: number;
				step_name: string;
				step_index: number;
				status: string;
				output: string | null;
				error: string | null;
				duration_ms: number | null;
				attempt: number | null;
				max_retries: number | null;
				created_at: number;
			}>;

			return c.json({
				execution: {
					id: execution.id,
					status: execution.status.toUpperCase(),
					input: execution.input
						? (JSON.parse(execution.input) as unknown)
						: null,
					output: execution.output
						? (JSON.parse(execution.output) as unknown)
						: null,
					startedAt: execution.started_at
						? new Date(execution.started_at * 1000).toISOString()
						: null,
					completedAt: execution.completed_at
						? new Date(execution.completed_at * 1000).toISOString()
						: null,
					durationMs:
						execution.started_at && execution.completed_at
							? (execution.completed_at - execution.started_at) * 1000
							: null,
					stepsCount: steps.length,
					stepsCompleted: steps.filter((s) => s.status === "completed").length,
					// Set while the execution sleeps on step.sleep().
					resumeAt: execution.resume_at
						? new Date(execution.resume_at).toISOString()
						: null,
					errorMessage: execution.error,
					createdAt: new Date(execution.created_at * 1000).toISOString(),
				},
				steps: steps.map((s) => ({
					id: String(s.id),
					stepName: s.step_name,
					stepIndex: s.step_index,
					status: s.status.toUpperCase(),
					input: s.output
						? extractStepInput(JSON.parse(s.output) as unknown)
						: null,
					output: s.output
						? extractStepOutput(JSON.parse(s.output) as unknown)
						: null,
					errorMessage: s.error,
					durationMs: s.duration_ms,
					attempt: s.attempt,
					maxRetries: s.max_retries,
					retryAttempts: s.output
						? extractStepRetryAttempts(JSON.parse(s.output) as unknown)
						: [],
					createdAt: new Date(s.created_at * 1000).toISOString(),
				})),
			});
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	});

	// File Storage API routes
	app.get("/api/fs/:binding/download", async (c) => {
		const value = config.fs?.[c.req.param("binding")];
		const fileStore = options.fileStore;
		if (!value || !fileStore) {
			return c.json({ error: "File storage binding not found" }, 404);
		}
		let key: string;
		try {
			key = validateFsKey(c.req.query("key"));
		} catch {
			return c.json({ error: "Invalid key" }, 400);
		}
		const result = await fileStore(getFileStorageName(value)).get(key);
		if (!result?.body) {
			return c.json({ error: "File not found" }, 404);
		}
		const filename = key.split("/").pop() ?? key;
		return new Response(result.body, {
			headers: {
				"Content-Type": result.meta.contentType,
				"Content-Length": String(result.meta.size),
				"Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
				"X-Content-Type-Options": "nosniff",
				"Content-Security-Policy": "default-src 'none'; sandbox",
				"Cache-Control": "no-store",
			},
		});
	});

	app.get("/api/fs/:binding/entries", (c) => {
		const binding = c.req.param("binding");
		const bindingValue = config.fs?.[binding];
		const fsName = bindingValue ? getFileStorageName(bindingValue) : undefined;
		const limit = parseInt(c.req.query("limit") || "20", 10);
		const offset = parseInt(c.req.query("offset") || "0", 10);

		if (!fsName) {
			return c.json({ error: "File storage binding not found" }, 404);
		}

		try {
			const db = dbManager.emulatorDb;

			const total = (
				db
					.prepare(`SELECT COUNT(*) as count FROM fs_entries WHERE fs_name = ?`)
					.get(fsName) as { count: number }
			).count;

			const entries = db
				.prepare(
					`SELECT key, size, content_type, created_at
					 FROM fs_entries
					 WHERE fs_name = ?
					 ORDER BY key ASC
					 LIMIT ? OFFSET ?`,
				)
				.all(fsName, limit, offset) as Array<{
				key: string;
				size: number;
				content_type: string;
				created_at: number;
			}>;

			return c.json({
				entries: entries.map((e) => ({
					key: e.key,
					size: e.size,
					contentType: e.content_type,
					createdAt: new Date(e.created_at * 1000).toISOString(),
				})),
				total,
				limit,
				offset,
			});
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	});

	// Cron API routes
	app.get("/api/cron/:binding/executions", (c) => {
		const binding = c.req.param("binding");
		const cronExpression = config.cron?.[binding];
		const limit = parseInt(c.req.query("limit") ?? "20", 10);

		if (!cronExpression) {
			return c.json({ error: "Cron binding not found" }, 404);
		}

		try {
			const db = dbManager.emulatorDb;

			const executions = db
				.prepare(
					`SELECT id, cron_name, cron_expression, status, error, duration_ms, triggered_at, completed_at, created_at
					 FROM cron_executions
					 WHERE cron_name = ?
					 ORDER BY triggered_at DESC
					 LIMIT ?`,
				)
				.all(binding, limit) as Array<{
				id: string;
				cron_name: string;
				cron_expression: string;
				status: string;
				error: string | null;
				duration_ms: number | null;
				triggered_at: number;
				completed_at: number | null;
				created_at: number;
			}>;

			return c.json({
				cronExpression,
				executions: executions.map((e) => ({
					id: e.id,
					status: e.status.toUpperCase(),
					error: e.error,
					durationMs: e.duration_ms,
					triggeredAt: new Date(e.triggered_at * 1000).toISOString(),
					completedAt: e.completed_at
						? new Date(e.completed_at * 1000).toISOString()
						: null,
					createdAt: new Date(e.created_at * 1000).toISOString(),
				})),
			});
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	});

	app.post("/api/cron/:binding/trigger", async (c) => {
		const binding = c.req.param("binding");
		const cronExpression = config.cron?.[binding];

		if (!cronExpression) {
			return c.json({ error: "Cron binding not found" }, 404);
		}

		const workerUrl = resolveWorkerUrl(binding);
		if (!workerUrl) {
			return c.json(
				{ error: "Worker URL not configured; cannot trigger cron" },
				500,
			);
		}

		try {
			await triggerScheduledHandler(
				dbManager.emulatorDb,
				binding,
				cronExpression,
				new Date(),
				workerUrl,
			);
			return c.json({ ok: true });
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	});

	// Timer API routes
	app.get("/api/timer/:binding/entries", (c) => {
		const binding = c.req.param("binding");
		const timerName = config.timer?.[binding];
		const limit = parseInt(c.req.query("limit") ?? "20", 10);
		const offset = parseInt(c.req.query("offset") ?? "0", 10);

		if (!timerName) {
			return c.json({ error: "Timer binding not found" }, 404);
		}

		try {
			const db = dbManager.emulatorDb;

			const total = (
				db
					.prepare(
						`SELECT COUNT(*) as count FROM timer_entries WHERE timer_name = ?`,
					)
					.get(timerName) as { count: number }
			).count;

			const entries = db
				.prepare(
					`SELECT id, scheduled_time, payload, interval_ms, status, created_at
					 FROM timer_entries
					 WHERE timer_name = ?
					 ORDER BY scheduled_time DESC
					 LIMIT ? OFFSET ?`,
				)
				.all(timerName, limit, offset) as Array<{
				id: string;
				scheduled_time: number;
				payload: string | null;
				interval_ms: number | null;
				status: string;
				created_at: number;
			}>;

			return c.json({
				entries: entries.map((e) => ({
					id: e.id,
					scheduledTime: new Date(e.scheduled_time * 1000).toISOString(),
					payload: e.payload ? (JSON.parse(e.payload) as unknown) : null,
					intervalMs: e.interval_ms,
					status: e.status.toUpperCase(),
					createdAt: new Date(e.created_at * 1000).toISOString(),
				})),
				total,
				limit,
				offset,
			});
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	});

	app.get("/api/timer/:binding/metrics", (c) => {
		const binding = c.req.param("binding");
		const timerName = config.timer?.[binding];

		if (!timerName) {
			return c.json({ error: "Timer binding not found" }, 404);
		}

		try {
			const db = dbManager.emulatorDb;

			const metrics = { pending: 0, fired: 0 };

			const statusCounts = db
				.prepare(
					`SELECT status, COUNT(*) as count
					 FROM timer_entries
					 WHERE timer_name = ?
					 GROUP BY status`,
				)
				.all(timerName) as Array<{ status: string; count: number }>;

			for (const row of statusCounts) {
				if (row.status === "pending") {
					metrics.pending = row.count;
				} else if (row.status === "fired") {
					metrics.fired = row.count;
				}
			}

			return c.json({ metrics });
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	});

	app.get("/api/timer/:binding/executions", (c) => {
		const binding = c.req.param("binding");
		const timerName = config.timer?.[binding];
		const limit = parseInt(c.req.query("limit") ?? "20", 10);

		if (!timerName) {
			return c.json({ error: "Timer binding not found" }, 404);
		}

		try {
			const db = dbManager.emulatorDb;

			const executions = db
				.prepare(
					`SELECT id, timer_id, scheduled_time, status, error, duration_ms, created_at
					 FROM timer_executions
					 WHERE timer_name = ?
					 ORDER BY created_at DESC
					 LIMIT ?`,
				)
				.all(timerName, limit) as Array<{
				id: number;
				timer_id: string;
				scheduled_time: number;
				status: string;
				error: string | null;
				duration_ms: number | null;
				created_at: number;
			}>;

			return c.json({
				executions: executions.map((e) => ({
					id: e.id,
					timerId: e.timer_id,
					scheduledTime: new Date(e.scheduled_time * 1000).toISOString(),
					status: e.status.toUpperCase(),
					error: e.error,
					durationMs: e.duration_ms,
					createdAt: new Date(e.created_at * 1000).toISOString(),
				})),
			});
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	});

	// Static file serving for dashboard
	if (hasDashboard) {
		// Serve static assets
		app.get("/assets/*", (c) => {
			const path = c.req.path;
			const filePath = join(dashboardDistPath, path);

			if (!existsSync(filePath)) {
				return c.notFound();
			}

			const content = readFileSync(filePath);
			const mimeType = getMimeType(filePath);

			return new Response(content, {
				headers: {
					"Content-Type": mimeType,
					"Cache-Control": "public, max-age=31536000",
				},
			});
		});

		// Serve index.html for all non-API routes (SPA routing)
		// Note: /db, /queues, /workflows are SPA client-side routes that need index.html
		// The mock service endpoints (/db POST, /queue/* POST, /workflow/* POST) don't conflict
		// because this is a GET handler only
		app.get("*", (c) => {
			// Skip API routes - they have specific handlers
			if (c.req.path.startsWith("/api/")) {
				return c.notFound();
			}

			const indexPath = join(dashboardDistPath, "index.html");
			if (!existsSync(indexPath)) {
				return c.text(
					"Dashboard not found. Run 'pnpm build' in packages/dev-dashboard.",
					404,
				);
			}

			const content = readFileSync(indexPath, "utf-8");
			return c.html(content);
		});
	}
}
