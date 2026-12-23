// API client for local dev dashboard
// All requests go to the mock server which is running on the same port

export interface PloyAuthConfig {
	binding: string;
}

export interface PloyEmailConfig {
	binding?: string;
	from?: string;
	allowed_from?: string[];
	receive?: string[];
	inbox?: boolean;
}

export interface PloyConfig {
	db?: Record<string, { name: string }>;
	queue?: Record<
		string,
		{ name: string; maxAttempts?: number; visibilityTimeoutSeconds?: number }
	>;
	state?: Record<string, string>;
	cache?: Record<string, string>;
	fs?: Record<string, string>;
	workflow?: Record<string, { name: string; className: string }>;
	cron?: Record<string, string>;
	timer?: Record<string, string>;
	sandbox?: Record<string, string>;
	auth?: PloyAuthConfig;
	email?: PloyEmailConfig;
}

export interface SandboxItem {
	id: string;
	externalId: string;
	status: string;
	image: string;
	containerId: string | null;
	sessionCount: number;
	lastActiveAt: string;
	active: boolean;
}

export interface QueryResult {
	results: Record<string, unknown>[];
	success: boolean;
	meta: {
		duration: number;
		rows_read: number;
		rows_written: number;
	};
	error?: string;
}

export interface TableInfo {
	name: string;
}

export interface Column {
	name: string;
	type: string;
	notNull: boolean;
	primaryKey: boolean;
}

export interface TableSchema {
	name: string;
	columns: Column[];
}

export interface QueueMetrics {
	pending: number;
	processing: number;
	acknowledged: number;
	failed: number;
	deadLetter: number;
}

export interface QueueMessage {
	id: string;
	status: string;
	payload?: unknown;
	attempt: number;
	lastError: string | null;
	createdAt: string;
}

export interface WorkflowExecution {
	id: string;
	status: string;
	input?: unknown;
	output?: unknown;
	startedAt: string | null;
	completedAt: string | null;
	durationMs: number | null;
	stepsCount: number;
	stepsCompleted: number;
	errorMessage: string | null;
	createdAt: string;
}

export interface WorkflowStep {
	id: string;
	stepName: string;
	stepIndex: number;
	status: string;
	input?: unknown;
	durationMs: number | null;
	output?: unknown;
	errorMessage?: string | null;
	attempt?: number | null;
	maxRetries?: number | null;
	retryAttempts?: Array<{
		attempt: number;
		errorMessage: string;
		durationMs?: number | null;
	}>;
	createdAt: string;
}

const API_BASE = "";

async function request<T>(path: string, options?: RequestInit): Promise<T> {
	const response = await fetch(`${API_BASE}${path}`, {
		...options,
		headers: {
			"Content-Type": "application/json",
			...options?.headers,
		},
	});

	if (!response.ok) {
		const error = await response.text();
		throw new Error(error || `Request failed: ${response.status}`);
	}

	return await response.json();
}

// Config API
export async function fetchConfig(): Promise<PloyConfig> {
	return await request<PloyConfig>("/api/config");
}

// Sandbox API
export async function fetchSandboxes(): Promise<{ sandboxes: SandboxItem[] }> {
	return await request<{ sandboxes: SandboxItem[] }>("/api/sandboxes");
}

// Database APIs
export async function executeQuery(
	bindingName: string,
	query: string,
): Promise<QueryResult> {
	return await request<QueryResult>(`/api/db/${bindingName}/query`, {
		method: "POST",
		body: JSON.stringify({ query }),
	});
}

export async function fetchTables(
	bindingName: string,
): Promise<{ tables: TableInfo[] }> {
	return await request<{ tables: TableInfo[] }>(
		`/api/db/${bindingName}/tables`,
	);
}

export async function fetchTableData(
	bindingName: string,
	tableName: string,
	limit: number,
	offset: number,
): Promise<{
	data: Record<string, unknown>[];
	columns: string[];
	total: number;
}> {
	return await request(
		`/api/db/${bindingName}/tables/${tableName}?limit=${limit}&offset=${offset}`,
	);
}

export async function fetchSchema(
	bindingName: string,
): Promise<{ tables: TableSchema[] }> {
	return await request<{ tables: TableSchema[] }>(
		`/api/db/${bindingName}/schema`,
	);
}

// State APIs
export interface StateEntry {
	key: string;
	value: string;
}

export interface StateEntriesResult {
	entries: StateEntry[];
	hasMore: boolean;
	limit: number;
	offset: number;
}

export async function fetchStateEntries(
	bindingName: string,
	limit: number = 20,
	offset: number = 0,
	search: string = "",
): Promise<StateEntriesResult> {
	const params = new URLSearchParams({
		limit: String(limit),
		offset: String(offset),
	});
	if (search) {
		params.set("search", search);
	}
	return await request<StateEntriesResult>(
		`/api/state/${bindingName}/entries?${params.toString()}`,
	);
}

// Cache APIs
export interface CacheEntry {
	key: string;
	value: string;
	/** Unix seconds when the entry expires, or null if it never expires. */
	expiresAt: number | null;
}

export interface CacheEntriesResult {
	entries: CacheEntry[];
	hasMore: boolean;
	limit: number;
	offset: number;
}

export async function fetchCacheEntries(
	bindingName: string,
	limit: number = 20,
	offset: number = 0,
	search: string = "",
): Promise<CacheEntriesResult> {
	const params = new URLSearchParams({
		limit: String(limit),
		offset: String(offset),
	});
	if (search) {
		params.set("search", search);
	}
	return await request<CacheEntriesResult>(
		`/api/cache/${bindingName}/entries?${params.toString()}`,
	);
}

// Queue APIs
export async function fetchQueueMetrics(
	bindingName: string,
): Promise<{ metrics: QueueMetrics }> {
	return await request<{ metrics: QueueMetrics }>(
		`/api/queue/${bindingName}/metrics`,
	);
}

export async function fetchQueueMessages(
	bindingName: string,
	limit: number = 10,
): Promise<{ messages: QueueMessage[] }> {
	return await request<{ messages: QueueMessage[] }>(
		`/api/queue/${bindingName}/messages?limit=${limit}`,
	);
}

// Workflow APIs
export async function fetchWorkflowExecutions(
	bindingName: string,
	limit: number = 20,
	offset: number = 0,
	status?: string,
	since?: string,
): Promise<{
	executions: WorkflowExecution[];
	total: number;
	limit: number;
	offset: number;
}> {
	const params = new URLSearchParams({
		limit: String(limit),
		offset: String(offset),
	});
	if (status) {
		params.set("status", status);
	}
	if (since) {
		params.set("since", since);
	}
	return await request<{
		executions: WorkflowExecution[];
		total: number;
		limit: number;
		offset: number;
	}>(`/api/workflow/${bindingName}/executions?${params.toString()}`);
}

export async function fetchWorkflowExecution(
	bindingName: string,
	executionId: string,
): Promise<{ execution: WorkflowExecution; steps: WorkflowStep[] }> {
	return await request<{ execution: WorkflowExecution; steps: WorkflowStep[] }>(
		`/api/workflow/${bindingName}/executions/${executionId}`,
	);
}

// Timer APIs
export interface TimerEntry {
	id: string;
	scheduledTime: string;
	payload: unknown;
	intervalMs: number | null;
	status: string;
	createdAt: string;
}

export interface TimerMetrics {
	pending: number;
	fired: number;
}

export interface TimerExecution {
	id: number;
	timerId: string;
	scheduledTime: string;
	status: string;
	error: string | null;
	durationMs: number | null;
	createdAt: string;
}

export async function fetchTimerEntries(
	bindingName: string,
	limit: number = 20,
	offset: number = 0,
): Promise<{
	entries: TimerEntry[];
	total: number;
	limit: number;
	offset: number;
}> {
	return await request(
		`/api/timer/${bindingName}/entries?limit=${limit}&offset=${offset}`,
	);
}

export async function fetchTimerMetrics(
	bindingName: string,
): Promise<{ metrics: TimerMetrics }> {
	return await request<{ metrics: TimerMetrics }>(
		`/api/timer/${bindingName}/metrics`,
	);
}

export async function fetchTimerExecutions(
	bindingName: string,
	limit: number = 20,
): Promise<{ executions: TimerExecution[] }> {
	return await request<{ executions: TimerExecution[] }>(
		`/api/timer/${bindingName}/executions?limit=${limit}`,
	);
}

// Cron APIs
export interface CronExecution {
	id: string;
	status: string;
	error: string | null;
	durationMs: number | null;
	triggeredAt: string;
	completedAt: string | null;
	createdAt: string;
}

export interface CronExecutionsResult {
	cronExpression: string;
	executions: CronExecution[];
}

export async function fetchCronExecutions(
	bindingName: string,
	limit: number = 20,
): Promise<CronExecutionsResult> {
	return await request<CronExecutionsResult>(
		`/api/cron/${bindingName}/executions?limit=${limit}`,
	);
}

export async function triggerCron(bindingName: string): Promise<{ ok: true }> {
	return await request<{ ok: true }>(`/api/cron/${bindingName}/trigger`, {
		method: "POST",
	});
}

// Auth Database APIs
export async function fetchAuthTables(): Promise<{ tables: TableInfo[] }> {
	return await request<{ tables: TableInfo[] }>("/api/auth/tables");
}

export async function fetchAuthTableData(
	tableName: string,
	limit: number,
	offset: number,
): Promise<{
	data: Record<string, unknown>[];
	columns: string[];
	total: number;
}> {
	return await request(
		`/api/auth/tables/${tableName}?limit=${limit}&offset=${offset}`,
	);
}

export async function fetchAuthSchema(): Promise<{ tables: TableSchema[] }> {
	return await request<{ tables: TableSchema[] }>("/api/auth/schema");
}

export async function executeAuthQuery(query: string): Promise<QueryResult> {
	return await request<QueryResult>("/api/auth/query", {
		method: "POST",
		body: JSON.stringify({ query }),
	});
}

// Auth Settings APIs
export interface AuthSettings {
	sessionTokenExpiry: number;
	/** 0 keeps the expiry fixed at sign-in. */
	sessionUpdateAge: number;
	/** Null allows sessions up to 400 days. */
	sessionMaxLifetime: number | null;
	/** 0 disables the session cookie cache. */
	sessionCookieCacheMaxAge: number;
	allowSignups: boolean;
	requireEmailVerification: boolean;
	/** Where the email verification link also signs in. */
	verificationLinkSignIn: "any_browser" | "same_browser";
	requireName: boolean;
	/** `*.localhost` parent domain the session is shared across, or null. */
	cookieDomain: string | null;
}

export async function fetchAuthSettings(): Promise<AuthSettings> {
	return await request<AuthSettings>("/api/auth/settings");
}

export async function updateAuthSettings(
	settings: Partial<AuthSettings>,
): Promise<AuthSettings> {
	return await request<AuthSettings>("/api/auth/settings", {
		method: "PATCH",
		body: JSON.stringify(settings),
	});
}

// Local inbox APIs (auth and worker emails)
export interface AuthEmailSummary {
	id: string;
	createdAt: string;
	purpose: "auth" | "worker";
	from: string | null;
	to: string;
	subject: string;
}

export interface AuthEmail extends AuthEmailSummary {
	cc: string | null;
	bcc: string | null;
	replyTo: string | null;
	html: string;
	text: string;
}

export async function fetchAuthEmails(): Promise<{
	emails: AuthEmailSummary[];
}> {
	return await request<{ emails: AuthEmailSummary[] }>("/api/auth/emails");
}

export async function fetchAuthEmail(
	id: string,
): Promise<{ email: AuthEmail }> {
	return await request<{ email: AuthEmail }>(
		`/api/auth/emails/${encodeURIComponent(id)}`,
	);
}

export async function clearAuthEmails(): Promise<{ success: boolean }> {
	return await request<{ success: boolean }>("/api/auth/emails", {
		method: "DELETE",
	});
}

export interface TestEmailInput {
	from: string;
	to: string;
	subject: string;
	text: string;
}

export interface TestEmailResult {
	id: string;
	status: number;
	result: {
		success?: boolean;
		rejected?: string;
		/** Sent to a relay address and relayed to the original sender. */
		relayed?: boolean;
		error?: string;
	} | null;
}

/** Delivers a test email to the worker's email() handler. */
export async function sendTestEmail(
	input: TestEmailInput,
): Promise<TestEmailResult> {
	return await request<TestEmailResult>("/api/email/test", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(input),
	});
}

// File Storage APIs
export interface FileStorageEntry {
	key: string;
	size: number;
	contentType: string;
	createdAt: string;
}

export interface FileStorageEntriesResult {
	entries: FileStorageEntry[];
	total: number;
	limit: number;
	offset: number;
}

export function fileStorageDownloadUrl(
	bindingName: string,
	key: string,
): string {
	return `/api/fs/${encodeURIComponent(bindingName)}/download?key=${encodeURIComponent(key)}`;
}

export async function fetchFileStorageEntries(
	bindingName: string,
	limit: number = 20,
	offset: number = 0,
): Promise<FileStorageEntriesResult> {
	return await request<FileStorageEntriesResult>(
		`/api/fs/${bindingName}/entries?limit=${limit}&offset=${offset}`,
	);
}
