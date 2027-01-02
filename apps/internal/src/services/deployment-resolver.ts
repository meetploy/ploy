import { HTTPException } from "hono/http-exception";

import { drainSWRCache, getSWRCache } from "@meetploy/cache";
import {
	db,
	DeploymentProtection,
	DeploymentStatus,
	DnsManagementMode,
	eq,
	OrganizationStatus,
	ProjectStatus,
	RequestLogs,
	tables,
} from "@meetploy/db";
import { decideRequestLogs, logger } from "@meetploy/logger";
import {
	constructPloyUrls,
	domainAndParents,
	getUiUrl,
	isPlatformHostname,
	MemorySWRCache,
	REDIRECT_STATUS_CODE,
	resolveWorkerCpuLimitMs,
	resolveWorkerJobCpuLimitsMs,
	substituteEnvVars,
	usageLimitsEnforced,
	type WorkerJobCpuLimitsMs,
} from "@meetploy/shared";

import { canUseProductionAuth } from "./auth-access.js";

interface DatabaseBinding {
	bindingName: string;
	databaseId: string;
}

interface QueueBinding {
	bindingName: string;
	queueId: string;
	queueName: string;
}

interface WorkflowBinding {
	bindingName: string;
	workflowId: string;
	workflowName: string;
}

interface StateBinding {
	bindingName: string;
	stateId: string;
	stateName: string;
}

interface CacheBinding {
	bindingName: string;
	cacheId: string;
	cacheName: string;
}

interface FsBinding {
	bindingName: string;
	fsId: string;
	fsName: string;
	maxObjectSize: number | null;
}

interface TimerBinding {
	bindingName: string;
	timerId: string;
	timerName: string;
}

interface AuthBinding {
	bindingName: string;
	databaseId: string;
}

interface EmailBinding {
	// Null when the project only receives email.
	bindingName: string | null;
}

interface SandboxBinding {
	bindingName: string;
}

interface ServiceBinding {
	bindingName: string;
	targetProjectId: string;
	targetDeploymentId: string;
	/** Production host of the target project; the handler routes internally. */
	targetHost: string;
}

interface RedirectInstruction {
	/** Absolute http(s) base URL; the handler appends the request path/query. */
	url: string;
	statusCode: number;
}

interface ResolvedResult {
	projectId: string;
	// Absent when the host redirects rather than serving a deployment.
	deploymentId?: string;
	/** The address serves this deployment for ever, as one of a commit does. */
	immutable?: boolean;
	building?: { buildUrl: string };
	projectKind?: "static" | "dynamic";
	/** Stored kind only. Absent for legacy deployments, even when projectKind is known. */
	deploymentKind?: "static" | "dynamic";
	staticAssetFallback?: { deploymentId: string; expiresAt: number };
	organizationId: string;
	redirect?: RedirectInstruction;
	customDomainId?: string;
	environmentVariables?: Record<string, string>;
	databaseBindings?: DatabaseBinding[];
	queueBindings?: QueueBinding[];
	cacheBindings?: CacheBinding[];
	stateBindings?: StateBinding[];
	fsBindings?: FsBinding[];
	// Deployments built before binary File Storage keep a string get() body.
	fsStringBody?: boolean;
	workflowBindings?: WorkflowBinding[];
	timerBindings?: TimerBinding[];
	authBinding?: AuthBinding;
	emailBinding?: EmailBinding;
	sandboxBindings?: SandboxBinding[];
	serviceBindings?: ServiceBinding[];
	// Declared bindings with no eligible target; the handler answers their
	// calls with 503 instead of leaving them undefined on the worker's env.
	unavailableServiceBindings?: string[];
	ai?: boolean;
	logLevel?: "trace" | "debug" | "info" | "warn" | "error";
	// CPU time one request may spend in the deployment's JavaScript, from the
	// organization's plan. Absent means no limit.
	cpuLimitMs?: number;
	// CPU time per background invocation (cron run, queue message, timer fire,
	// workflow execution), from the organization's plan.
	jobCpuLimitsMs?: WorkerJobCpuLimitsMs;
	// The organization is over its monthly allowance and limits are enforced:
	// the handler answers 402 instead of running the deployment.
	usageLimited?: boolean;
	// Set when this host requires a Ploy sign-in; the handler sends visitors
	// without an access session to `signInUrl`.
	accessProtection?: { signInUrl: string };
	requestLogs: RequestLogs;
	// The setting could not be read again in time, so it may have changed since.
	requestLogsOutdated?: true;
}

/**
 * What the bindings cache holds. It keeps entries for longer than a changed
 * request logs setting may take, so the setting is added outside of it.
 */
type ResolvedBindings = Omit<
	ResolvedResult,
	"requestLogs" | "requestLogsOutdated"
>;

/** The request logs setting of a resolved project, and when it was read. */
interface RequestLogsSource {
	// Both are absent on entries cached before the setting existed.
	requestLogs?: RequestLogs;
	loadedAt?: number;
}

interface ResolvedTarget {
	project: {
		id: string;
		kind: "static" | "dynamic";
		organizationId: string;
		deploymentUrl: string;
		ai: boolean | null;
		logLevel: "trace" | "debug" | "info" | "warn" | "error" | null;
		// Absent on targets cached before the column existed.
		deploymentProtection?: DeploymentProtection;
		requestLogs?: RequestLogs;
	};
	loadedAt?: number;
	deploymentId: string;
	// The host is a production surface (the production URL or a domain), as
	// opposed to a branch or commit preview URL.
	production?: boolean;
	customDomainId?: string;
	customDomain?: string;
	// True when the host already pins an exact deployment (a SHA/commit URL).
	// Such targets are immutable and must ignore any skew-protection pin.
	immutable?: boolean;
	logContext: Record<string, unknown>;
}

/**
 * A host that redirects instead of serving. Carries the owning project so that
 * logging and analytics keep working, but resolves no deployment or bindings —
 * which means a redirect domain works even on a project with no deployments.
 */
interface RedirectTarget extends RequestLogsSource {
	redirect: RedirectInstruction;
	projectId: string;
	organizationId: string;
	customDomainId: string;
	logContext: Record<string, unknown>;
}

interface BuildingTarget extends RequestLogsSource {
	building: true;
	deploymentId: string;
	projectId: string;
	organizationId: string;
}

/**
 * A host that resolves to nothing: unknown, without a servable deployment, or
 * owned by a deleted project or organization. Returned rather than thrown so it
 * is cached like any other target: a factory error is never cached, so unknown
 * hosts (bot scans, stale preview URLs) re-ran the full lookup chain on every
 * request, and a host that stopped resolving kept serving the last good target
 * for the stale-if-error window.
 */
interface InactiveTarget {
	inactive: true;
	message?: string;
}

type ResolvedTargetOrRedirect =
	| ResolvedTarget
	| RedirectTarget
	| BuildingTarget;

function isInactiveTarget(
	target: ResolvedTargetOrRedirect | InactiveTarget,
): target is InactiveTarget {
	return "inactive" in target;
}

function isRedirectTarget(
	target: ResolvedTargetOrRedirect,
): target is RedirectTarget {
	return "redirect" in target;
}

function isBuildingTarget(
	target: ResolvedTargetOrRedirect,
): target is BuildingTarget {
	return "building" in target;
}

function isBuildingStatus(status: DeploymentStatus): boolean {
	return (
		status === DeploymentStatus.PENDING ||
		status === DeploymentStatus.SYNCING ||
		status === DeploymentStatus.BUILDING ||
		status === DeploymentStatus.UPLOADING
	);
}

function buildBuildingTarget(
	deployment: { id: string },
	project: { id: string; organizationId: string; requestLogs: RequestLogs },
): BuildingTarget {
	return {
		building: true,
		deploymentId: deployment.id,
		projectId: project.id,
		organizationId: project.organizationId,
		requestLogs: project.requestLogs,
	};
}

function buildBuildingResult(target: BuildingTarget): ResolvedResult {
	return {
		projectId: target.projectId,
		organizationId: target.organizationId,
		...requestLogsResult(target),
		building: {
			buildUrl: `${getUiUrl()}/dashboard/${encodeURIComponent(target.organizationId)}/${encodeURIComponent(target.projectId)}/deployments/${encodeURIComponent(target.deploymentId)}`,
		},
	};
}

function getResolverCacheSeconds() {
	return {
		freshSeconds: process.env.DEPLOYMENT_RESOLVER_FRESH_SECONDS
			? Number(process.env.DEPLOYMENT_RESOLVER_FRESH_SECONDS)
			: 10,
		staleSeconds: process.env.DEPLOYMENT_RESOLVER_STALE_SECONDS
			? Number(process.env.DEPLOYMENT_RESOLVER_STALE_SECONDS)
			: 20,
		staleIfErrorSeconds: process.env.DEPLOYMENT_RESOLVER_STALE_IF_ERROR_SECONDS
			? Number(process.env.DEPLOYMENT_RESOLVER_STALE_IF_ERROR_SECONDS)
			: 3600,
	};
}

/**
 * Cache settings for the project-bindings lookup.
 *
 * Held longer than the host→deployment lookup on purpose. `getSWRCache` kicks
 * off a background refresh on every read once an entry is past `fresh`, so a
 * continuously-hit host re-ran the (very large) bindings query every 10s. Env
 * vars and bindings only change on redeploy, and a redeploy produces a new
 * deployment id — which is part of this cache key — so a longer window cannot
 * serve stale bindings for a new deployment. The host→deployment lookup keeps
 * the short window so promoting a deployment still takes effect quickly.
 */
function getBindingsCacheSeconds() {
	const base = getResolverCacheSeconds();

	return {
		...base,
		freshSeconds: process.env.DEPLOYMENT_RESOLVER_BINDINGS_FRESH_SECONDS
			? Number(process.env.DEPLOYMENT_RESOLVER_BINDINGS_FRESH_SECONDS)
			: 60,
	};
}

/** Room for the lookup itself and for clocks that differ between processes. */
const SETTING_AGE_TOLERANCE_MS = 5_000;

/**
 * Whether a setting is older than the resolver caches keep one while they can
 * refresh it. Only a failed refresh returns such an entry, and by then the
 * project may have turned its request logs off.
 */
function isOutdated({ loadedAt }: RequestLogsSource): boolean {
	const { freshSeconds, staleSeconds } = getResolverCacheSeconds();
	return (
		loadedAt !== undefined &&
		Date.now() - loadedAt >
			(freshSeconds + staleSeconds) * 1000 + SETTING_AGE_TOLERANCE_MS
	);
}

function requestLogsResult(
	source: RequestLogsSource,
): Pick<ResolvedResult, "requestLogs" | "requestLogsOutdated"> {
	return {
		requestLogs: source.requestLogs ?? RequestLogs.FULL,
		...(isOutdated(source) ? { requestLogsOutdated: true } : {}),
	};
}

function requestLogsSource(
	target: ResolvedTargetOrRedirect,
): RequestLogsSource {
	return "project" in target
		? { ...target.project, loadedAt: target.loadedAt }
		: target;
}

/**
 * Whether the project keeps request logs, which also decides whether our own
 * lines about the request may name it.
 */
function decideKeepsRequestLogs(source: RequestLogsSource): boolean {
	const { requestLogs, requestLogsOutdated } = requestLogsResult(source);
	const keeps = requestLogs === RequestLogs.FULL && !requestLogsOutdated;
	decideRequestLogs(keeps ? "full" : "off");
	return keeps;
}

const deploymentResolverCache = new MemorySWRCache<ResolvedBindings>();

export async function drainDeploymentResolver(): Promise<void> {
	// The memory cache can start Redis-backed refreshes, so drain it first.
	await deploymentResolverCache.drain();
	await drainSWRCache();
}

/**
 * Fetch all project bindings and env vars using a single drizzle findFirst
 * with relational includes. Returns null if the project is not found.
 *
 * Every relation is explicitly projected. Ten relations, six of them nested,
 * expand into sixteen `left join lateral … row_to_json` subqueries, so
 * selecting whole rows made this one of the largest queries the platform
 * issues — and shipped secrets (env var values, the auth JWT secret) that the
 * caller never reads. Only the fields consumed below are requested.
 */
async function getProjectWithBindings(projectId: string) {
	return await db.query.project.findFirst({
		where: { id: { eq: projectId } },
		columns: { id: true, deploymentProtection: true },
		with: {
			organization: { columns: { plan: true, usageLimitedAt: true } },
			repository: { columns: { defaultBranch: true } },
			environmentVariables: { columns: { key: true, value: true } },
			databaseBindings: {
				columns: { bindingName: true, databaseId: true },
			},
			queueBindings: {
				columns: { bindingName: true, queueId: true },
				with: { queue: { columns: { name: true } } },
			},
			workflowBindings: {
				columns: { bindingName: true, workflowId: true },
				with: { workflow: { columns: { name: true } } },
			},
			cacheBindings: {
				columns: { bindingName: true, cacheId: true },
				with: { cache: { columns: { name: true } } },
			},
			stateBindings: {
				columns: { bindingName: true, stateId: true },
				with: { state: { columns: { name: true } } },
			},
			fileStorageBindings: {
				columns: {
					bindingName: true,
					fileStorageId: true,
					maxObjectSize: true,
				},
				with: { fileStorage: { columns: { name: true } } },
			},
			timerBindings: {
				columns: { bindingName: true, timerId: true },
				with: { timer: { columns: { name: true } } },
			},
			sandboxBindings: { columns: { bindingName: true } },
			serviceBindings: {
				columns: {
					bindingName: true,
					targetProjectId: true,
					targetBranch: true,
				},
				with: {
					targetProject: {
						columns: {
							id: true,
							organizationId: true,
							status: true,
							deploymentUrl: true,
							repositoryId: true,
							latestDeploymentId: true,
						},
					},
				},
			},
			authBinding: {
				columns: {
					bindingName: true,
					databaseId: true,
					schemaReady: true,
					previewsEnabled: true,
				},
			},
			emailBinding: { columns: { bindingName: true } },
		},
	});
}

/**
 * Build enriched environment variables from raw env vars, project metadata,
 * and deployment info. Pure function - no DB access.
 */
export function buildEnvVars(
	rawEnvVars: Record<string, string>,
	project: {
		deploymentUrl: string;
		deploymentProtection?: "none" | "previews" | "all";
		defaultBranch?: string;
	},
	deployment: {
		id: string;
		commitSha: string;
		branch: string;
		skewProtection: boolean;
	},
	customDomain?: string,
): Record<string, string> {
	const customDomainSuffix = process.env.CUSTOM_DOMAIN ?? "ploy.localtest.me";
	const ployUrls = constructPloyUrls(
		project.deploymentUrl,
		deployment.commitSha,
		deployment.branch,
		customDomainSuffix,
		customDomain,
		project,
	);

	const substitutedEnvVars = substituteEnvVars(rawEnvVars, ployUrls);
	return {
		...substitutedEnvVars,
		PLOY_URL: ployUrls.url,
		PLOY_SHA_URL: ployUrls.shaUrl,
		PLOY_BRANCH_URL: ployUrls.branchUrl,
		PLOY_LIVE_URL: ployUrls.liveUrl,
		PLOY_BRANCH: ployUrls.branch,
		PLOY_COMMIT: ployUrls.commit,
		// Exposed at runtime so non-Next workers can attach the skew-protection
		// pin (`x-deployment-id`/`?dpl`) from their own code.
		PLOY_DEPLOYMENT_ID: deployment.id,
		...(deployment.skewProtection ? { PLOY_SKEW_PROTECTION: "1" } : {}),
	};
}

/**
 * Fetch project with all bindings via a single findFirst, build enriched env
 * vars, and assemble the resolved result. Used by all resolution paths.
 */
async function resolveProjectBindings(
	project: {
		id: string;
		kind: "static" | "dynamic";
		organizationId: string;
		deploymentUrl: string;
		ai: boolean | null;
		logLevel: "trace" | "debug" | "info" | "warn" | "error" | null;
	},
	deploymentId: string,
	opts: {
		includeStaticFallback?: boolean;
		customDomainId?: string;
		customDomain?: string;
		logContext: Record<string, unknown>;
	},
): Promise<ResolvedBindings> {
	const [projectWithBindings, deployment] = await Promise.all([
		getProjectWithBindings(project.id),
		db.query.deployment.findFirst({
			where: { id: { eq: deploymentId } },
			columns: {
				id: true,
				kind: true,
				commitSha: true,
				createdAt: true,
				status: true,
				sanitizedBranch: true,
				branch: true,
				skewProtection: true,
				sourceVerified: true,
				fsStringBody: true,
			},
		}),
	]);

	const rawEnvVars = (projectWithBindings?.environmentVariables ?? []).reduce<
		Record<string, string>
	>((acc, v) => {
		acc[v.key] = v.value;
		return acc;
	}, {});

	const authBindingRow = projectWithBindings?.authBinding;
	// Block every alias of the auth database when preview access is disabled
	// or the builder has not verified this deployment's repository ancestry.
	const defaultBranch = projectWithBindings?.repository?.defaultBranch;
	const canUseAuth = canUseProductionAuth(
		deployment,
		defaultBranch,
		authBindingRow,
	);
	const databaseBindings: DatabaseBinding[] = (
		projectWithBindings?.databaseBindings ?? []
	)
		.filter((b) => canUseAuth || b.databaseId !== authBindingRow?.databaseId)
		.map((b) => ({
			bindingName: b.bindingName,
			databaseId: b.databaseId,
		}));
	const queueBindings: QueueBinding[] = (
		projectWithBindings?.queueBindings ?? []
	).map((b) => ({
		bindingName: b.bindingName,
		queueId: b.queueId,
		queueName: b.queue?.name ?? "",
	}));
	const workflowBindings: WorkflowBinding[] = (
		projectWithBindings?.workflowBindings ?? []
	).map((b) => ({
		bindingName: b.bindingName,
		workflowId: b.workflowId,
		workflowName: b.workflow?.name ?? "",
	}));
	const cacheBindings: CacheBinding[] = (
		projectWithBindings?.cacheBindings ?? []
	).map((b) => ({
		bindingName: b.bindingName,
		cacheId: b.cacheId,
		cacheName: b.cache?.name ?? "",
	}));
	const stateBindings: StateBinding[] = (
		projectWithBindings?.stateBindings ?? []
	).map((b) => ({
		bindingName: b.bindingName,
		stateId: b.stateId,
		stateName: b.state?.name ?? "",
	}));
	const fsBindings: FsBinding[] = (
		projectWithBindings?.fileStorageBindings ?? []
	).map((b) => ({
		bindingName: b.bindingName,
		fsId: b.fileStorageId,
		fsName: b.fileStorage?.name ?? "",
		maxObjectSize: b.maxObjectSize,
	}));
	const timerBindings: TimerBinding[] = (
		projectWithBindings?.timerBindings ?? []
	).map((b) => ({
		bindingName: b.bindingName,
		timerId: b.timerId,
		timerName: b.timer?.name ?? "",
	}));
	const sandboxBindings: SandboxBinding[] = (
		projectWithBindings?.sandboxBindings ?? []
	).map((b) => ({
		bindingName: b.bindingName,
	}));
	// Resolved per request path (behind the bindings cache), so a new deployment
	// of the target project is picked up within the cache's fresh window.
	const { bindings: serviceBindings, unavailable: unavailableServiceBindings } =
		await resolveServiceBindings(
			project.organizationId,
			project.id,
			projectWithBindings?.serviceBindings ?? [],
		);
	const authBinding: AuthBinding | null =
		canUseAuth && authBindingRow
			? {
					bindingName: authBindingRow.bindingName,
					databaseId: authBindingRow.databaseId,
				}
			: null;

	const enrichedEnvVars =
		deployment?.commitSha && deployment?.branch
			? buildEnvVars(
					rawEnvVars,
					{
						deploymentUrl: project.deploymentUrl,
						deploymentProtection: projectWithBindings?.deploymentProtection,
						defaultBranch,
					},
					{
						id: deployment.id,
						commitSha: deployment.commitSha,
						branch: deployment.branch,
						skewProtection: deployment.skewProtection,
					},
					opts.customDomain,
				)
			: rawEnvVars;

	logger.info("Resolved deployment", {
		...opts.logContext,
		projectId: project.id,
		deploymentId,
		bindingCounts: {
			db: databaseBindings.length,
			queue: queueBindings.length,
			workflow: workflowBindings.length,
			cache: cacheBindings.length,
			state: stateBindings.length,
			fs: fsBindings.length,
			timer: timerBindings.length,
			sandbox: sandboxBindings.length,
			service: serviceBindings.length,
			auth: authBinding !== null,
		},
	});

	return {
		projectId: project.id,
		deploymentId,
		projectKind: deployment?.kind ?? project.kind,
		deploymentKind: deployment?.kind ?? undefined,
		staticAssetFallback:
			opts.includeStaticFallback &&
			// A legacy project kind is enough for its own URL, not proof that
			// a different deployment may serve bytes on that URL.
			deployment?.kind === "static" &&
			deployment.skewProtection &&
			deployment.status === DeploymentStatus.SUCCESS
				? await previousStaticAssetDeployment(project.id, deployment)
				: undefined,
		organizationId: project.organizationId,
		customDomainId: opts.customDomainId,
		environmentVariables:
			Object.keys(enrichedEnvVars).length > 0 ? enrichedEnvVars : undefined,
		databaseBindings:
			databaseBindings.length > 0 ? databaseBindings : undefined,
		queueBindings: queueBindings.length > 0 ? queueBindings : undefined,
		cacheBindings: cacheBindings.length > 0 ? cacheBindings : undefined,
		stateBindings: stateBindings.length > 0 ? stateBindings : undefined,
		fsBindings: fsBindings.length > 0 ? fsBindings : undefined,
		fsStringBody:
			fsBindings.length > 0 && deployment?.fsStringBody ? true : undefined,
		workflowBindings:
			workflowBindings.length > 0 ? workflowBindings : undefined,
		timerBindings: timerBindings.length > 0 ? timerBindings : undefined,
		sandboxBindings: sandboxBindings.length > 0 ? sandboxBindings : undefined,
		serviceBindings: serviceBindings.length > 0 ? serviceBindings : undefined,
		unavailableServiceBindings:
			unavailableServiceBindings.length > 0
				? unavailableServiceBindings
				: undefined,
		authBinding: authBinding ?? undefined,
		emailBinding: projectWithBindings?.emailBinding
			? { bindingName: projectWithBindings.emailBinding.bindingName }
			: undefined,
		ai: project.ai ?? undefined,
		logLevel: project.logLevel ?? undefined,
		cpuLimitMs: resolveWorkerCpuLimitMs(
			projectWithBindings?.organization?.plan,
			process.env,
		),
		jobCpuLimitsMs: resolveWorkerJobCpuLimitsMs(
			projectWithBindings?.organization?.plan,
			process.env,
		),
		usageLimited:
			usageLimitsEnforced(process.env) &&
			projectWithBindings?.organization?.usageLimitedAt
				? true
				: undefined,
	};
}

async function resolveCachedProjectBindings(
	project: ResolvedTarget["project"],
	deploymentId: string,
	opts: {
		includeStaticFallback?: boolean;
		customDomainId?: string;
		customDomain?: string;
		logContext: Record<string, unknown>;
	},
	cacheKey: string,
): Promise<ResolvedBindings> {
	const cacheOptions = getBindingsCacheSeconds();

	return await deploymentResolverCache.get(
		cacheKey,
		async () => {
			return await getSWRCache(
				cacheKey,
				() => resolveProjectBindings(project, deploymentId, opts),
				cacheOptions,
			);
		},
		{
			freshMs: cacheOptions.freshSeconds * 1000,
			staleMs:
				(cacheOptions.staleSeconds + cacheOptions.staleIfErrorSeconds) * 1000,
		},
	);
}

/**
 * The active project owning a deployment in the given status, or null.
 * Returns null rather than throwing so a refused deployment is cached too.
 */
async function findActiveRuntimeProject(
	projectId: string,
	deploymentId: string,
	status: DeploymentStatus = DeploymentStatus.SUCCESS,
): Promise<(ResolvedTarget["project"] & RequestLogsSource) | null> {
	const loadedAt = Date.now();
	const deployment = await db.query.deployment.findFirst({
		where: {
			id: { eq: deploymentId },
			projectId: { eq: projectId },
			status: { eq: status },
		},
		columns: { id: true },
		with: {
			project: {
				columns: {
					id: true,
					kind: true,
					organizationId: true,
					deploymentUrl: true,
					status: true,
					ai: true,
					logLevel: true,
					requestLogs: true,
				},
				with: { organization: { columns: { status: true } } },
			},
		},
	});

	if (
		!deployment?.project ||
		deployment.project.status !== ProjectStatus.ACTIVE ||
		deployment.project.organization?.status !== OrganizationStatus.ACTIVE
	) {
		return null;
	}

	return {
		id: deployment.project.id,
		kind: deployment.project.kind,
		organizationId: deployment.project.organizationId,
		deploymentUrl: deployment.project.deploymentUrl,
		ai: deployment.project.ai,
		logLevel: deployment.project.logLevel,
		requestLogs: deployment.project.requestLogs,
		loadedAt,
	};
}

/**
 * A deployment the builder has uploaded but not yet marked successful,
 * resolved like a runtime deployment so the handler can load it for the build
 * preflight. Uncached: nothing serves it yet, and the next lookup must see the
 * deployment's current status.
 */
export async function resolvePreflightDeployment(
	projectId: string,
	deploymentId: string,
): Promise<ResolvedResult | null> {
	const project = await findActiveRuntimeProject(
		projectId,
		deploymentId,
		DeploymentStatus.UPLOADING,
	);
	if (!project) {
		return null;
	}
	return {
		...(await resolveProjectBindings(project, deploymentId, {
			logContext: { resolver: "preflight", projectId, deploymentId },
		})),
		...requestLogsResult(project),
	};
}

/**
 * Every cron, queue, timer and workflow delivery resolves through here, so the
 * deployment check shares the host resolver's cache window: a deleted project
 * stops receiving deliveries as quickly as it stops serving requests.
 */
export async function resolveRuntimeDeployment(
	projectId: string,
	deploymentId: string,
	sourceHost?: string,
): Promise<ResolvedResult> {
	const project =
		process.env.E2E_TEST === "true"
			? await findActiveRuntimeProject(projectId, deploymentId)
			: await getSWRCache(
					`deployment-resolver-runtime-project:${projectId}:${deploymentId}`,
					() => findActiveRuntimeProject(projectId, deploymentId),
					getResolverCacheSeconds(),
				);

	if (!project) {
		throw new HTTPException(404, {
			message: "Runtime deployment not found",
		});
	}
	decideKeepsRequestLogs(project);
	const resolvedSource = sourceHost
		? await getCachedDeploymentTarget(sourceHost.toLowerCase())
		: undefined;
	// The project and deployment ids are the delivery's authority; the host only
	// adds custom-domain context. A host that no longer resolves (the project was
	// renamed after the message was queued) is ignored rather than failing every
	// pending delivery; one that now serves another project is still refused.
	const sourceTarget =
		resolvedSource && !isInactiveTarget(resolvedSource)
			? resolvedSource
			: undefined;
	if (
		sourceTarget &&
		(isRedirectTarget(sourceTarget) ||
			isBuildingTarget(sourceTarget) ||
			sourceTarget.project.id !== projectId)
	) {
		throw new HTTPException(404, {
			message: "Runtime deployment host not found",
		});
	}

	const bindings = await resolveCachedProjectBindings(
		project,
		deploymentId,
		{
			customDomainId: sourceTarget?.customDomainId,
			customDomain: sourceTarget?.customDomain,
			logContext: {
				resolver: "runtime-deployment",
				projectId,
				deploymentId,
			},
		},
		`deployment-resolver:runtime:${projectId}:${deploymentId}:${sourceTarget && sourceHost ? sourceHost : "unknown"}`,
	);
	return { ...bindings, ...requestLogsResult(project) };
}

async function resolveViaOrganizationDomain(
	url: string,
): Promise<ResolvedTarget | null> {
	// Parse the hostname to find the org domain and subdomain
	const parts = url.toLowerCase().split(".");
	const verifiedDomains = await db.query.organizationDomain.findMany({
		where: {
			domain: { in: domainAndParents(url) },
			nsVerified: true,
		},
	});

	// The outermost verified zone owns every name beneath it, so a domain
	// another organization registered inside it never routes.
	const zoneOwner = verifiedDomains.reduce<
		(typeof verifiedDomains)[number] | null
	>(
		(outermost, candidate) =>
			!outermost || candidate.domain.length < outermost.domain.length
				? candidate
				: outermost,
		null,
	)?.organizationId;

	// Try to find a matching organization domain (longest match first)
	for (let i = 0; i < parts.length - 1; i++) {
		const testApex = parts.slice(i).join(".");
		const subdomain = i === 0 ? "@" : parts.slice(0, i).join(".");

		const orgDomain = verifiedDomains.find(
			(candidate) =>
				candidate.domain === testApex &&
				candidate.dnsManagementMode === DnsManagementMode.PLOY_MANAGED &&
				candidate.organizationId === zoneOwner,
		);

		if (!orgDomain) {
			continue;
		}

		// Found an org domain, now look for a ployRouting DNS record
		const dnsRecord = await db.query.dnsRecord.findFirst({
			where: {
				organizationDomainId: { eq: orgDomain.id },
				name: { eq: subdomain },
				ployRouting: true,
			},
		});

		if (!dnsRecord || !dnsRecord.projectId) {
			continue;
		}

		// Found a ploy routing record, resolve to the project
		const project = await db.query.project.findFirst({
			where: { id: { eq: dnsRecord.projectId } },
		});

		if (!project) {
			logger.warn("Project not found for org domain DNS record", {
				domain: url,
				projectId: dnsRecord.projectId,
			});
			continue;
		}

		// Determine which deployment to use
		let deploymentId: string | null = null;

		if (dnsRecord.branch) {
			// Find the latest successful deployment for this branch
			const deployment = await db.query.deployment.findFirst({
				where: {
					projectId: { eq: project.id },
					branch: { eq: dnsRecord.branch },
					status: { eq: DeploymentStatus.SUCCESS },
				},
				orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
			});

			if (deployment) {
				deploymentId = deployment.id;
			}
		}

		// Fall back to latest deployment if no branch specified or branch deployment not found
		deploymentId ??= project.latestDeploymentId;

		if (!deploymentId) {
			throw new HTTPException(404, {
				message: "No deployment found for this domain",
			});
		}

		return {
			project,
			deploymentId,
			customDomain: url,
			production: true,
			logContext: {
				via: "organization domain",
				domain: url,
				orgDomain: testApex,
				subdomain,
			},
		};
	}

	return null;
}

/**
 * Resolve the deployment to serve for a project's "production" surface
 * (custom domain or platform production URL).
 *
 * Why: custom domains and the platform production URL must only ever serve
 * the project's default branch. Trusting `project.latestDeploymentId` alone
 * is not enough — past bugs and the rollback endpoint have been able to point
 * it at non-default-branch deployments. We enforce the invariant here at the
 * read boundary: prefer `latestDeploymentId` when it points at a default-
 * branch deployment (preserves rollback to older default-branch deployments),
 * otherwise fall back to the latest successful default-branch deployment.
 */
async function resolveDefaultBranchDeploymentId(project: {
	id: string;
	repositoryId: string | null;
	latestDeploymentId: string | null;
}): Promise<string | null> {
	if (!project.repositoryId) {
		return project.latestDeploymentId;
	}

	const repository = await db.query.repository.findFirst({
		where: { id: { eq: project.repositoryId } },
	});

	if (!repository) {
		return project.latestDeploymentId;
	}

	const defaultBranch = repository.defaultBranch;

	if (project.latestDeploymentId) {
		const latestDeployment = await db.query.deployment.findFirst({
			where: { id: { eq: project.latestDeploymentId } },
		});

		if (latestDeployment && latestDeployment.branch === defaultBranch) {
			return latestDeployment.id;
		}

		if (latestDeployment) {
			logger.warn(
				"project.latestDeploymentId points at a non-default-branch deployment; falling back to latest successful default-branch deployment",
				{
					projectId: project.id,
					latestDeploymentId: latestDeployment.id,
					latestDeploymentBranch: latestDeployment.branch,
					defaultBranch,
				},
			);
		}
	}

	const fallback = await db.query.deployment.findFirst({
		where: {
			projectId: { eq: project.id },
			branch: { eq: defaultBranch },
			status: { eq: DeploymentStatus.SUCCESS },
		},
		orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
	});

	return fallback?.id ?? null;
}

/**
 * Look up the verified custom domain (if any) configured for a project's
 * default branch. Used to surface the production custom domain via env vars
 * (PLOY_LIVE_URL / PLOY_URL) — including from feature-branch preview
 * deployments, which need to know the production URL but never serve on it.
 */
async function getDefaultBranchCustomDomain(project: {
	id: string;
	repositoryId: string | null;
}): Promise<{ domain: string } | null> {
	if (!project.repositoryId) {
		return null;
	}

	const repository = await db.query.repository.findFirst({
		where: { id: { eq: project.repositoryId } },
	});

	if (!repository) {
		return null;
	}

	// Several domains may serve the same branch, so the oldest one wins to keep
	// the reported live URL stable once a second domain is added.
	const customDomain = await db.query.customDomain.findFirst({
		where: {
			projectId: { eq: project.id },
			branch: { eq: repository.defaultBranch },
			verified: true,
		},
		orderBy: { createdAt: "asc" },
	});

	return customDomain ? { domain: customDomain.domain } : null;
}

async function resolveDeploymentTargetUncached(
	url: string,
): Promise<ResolvedTargetOrRedirect> {
	// First, try to resolve via organization domain DNS records (for Ploy-managed DNS)
	const orgDomainResult = await resolveViaOrganizationDomain(url);
	if (orgDomainResult) {
		return orgDomainResult;
	}

	// Check if this is a custom domain first (before stripping the platform domain)
	// Platform hostnames always resolve to their own deployment, never to a
	// custom domain row claiming the same name.
	const customDomainRecord = isPlatformHostname(url, process.env)
		? null
		: await db.query.customDomain.findFirst({
				where: { domain: { eq: url.toLowerCase() } },
			});

	if (customDomainRecord) {
		// Behind Caddy a request only arrives here once a certificate for the
		// domain exists, so the first request proves DNS points at Ploy. The
		// Google load balancer forwards any Host header over its fallback
		// certificate, so there the certificate sync verifies domains instead.
		if (!customDomainRecord.verified && shouldVerifyCustomDomainOnRequest()) {
			try {
				await db
					.update(tables.customDomain)
					.set({
						verified: true,
						verifiedAt: new Date(),
					})
					.where(eq(tables.customDomain.id, customDomainRecord.id));

				logger.info("Custom domain verified", {
					customDomainId: customDomainRecord.id,
					domain: customDomainRecord.domain,
				});
			} catch (error) {
				logger.error(
					"Failed to verify custom domain",
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		}

		// Get the project for this custom domain
		const project = await db.query.project.findFirst({
			where: { id: { eq: customDomainRecord.projectId } },
		});

		if (!project) {
			logger.warn("Project not found for custom domain", {
				domain: url,
			});
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		// A redirecting domain never serves a deployment, so stop before
		// resolving one — this also lets it work on a project with no deployments.
		if (customDomainRecord.redirectTo) {
			return {
				redirect: {
					url: customDomainRecord.redirectTo,
					statusCode: REDIRECT_STATUS_CODE,
				},
				projectId: project.id,
				organizationId: project.organizationId,
				requestLogs: project.requestLogs,
				customDomainId: customDomainRecord.id,
				logContext: {
					via: "custom domain redirect",
					domain: url,
					redirectTo: customDomainRecord.redirectTo,
				},
			};
		}

		const deploymentId = await resolveDefaultBranchDeploymentId(project);
		if (!deploymentId) {
			throw new HTTPException(404, {
				message: "No deployment found for this custom domain",
			});
		}

		return {
			project,
			deploymentId,
			customDomainId: customDomainRecord.id,
			customDomain: customDomainRecord.domain,
			production: true,
			logContext: { via: "custom domain", domain: url },
		};
	}

	// Strip custom domain suffix if present
	const customDomain = process.env.CUSTOM_DOMAIN ?? "ploy.localtest.me";
	if (customDomain && url.endsWith(`.${customDomain}`)) {
		url = url.slice(0, -customDomain.length - 1);
	}

	// Check for branch format first (---) then SHA format (--)
	if (url.includes("---")) {
		// Branch-based lookup: baseurl---sanitizedBranch
		const parts = url.split("---");
		const baseUrl = parts[0];
		const sanitizedBranchFromUrl = parts[1];

		const project = await db.query.project.findFirst({
			where: { deploymentUrl: { eq: baseUrl } },
		});

		if (!project) {
			logger.warn("Project not found for baseUrl", { baseUrl });
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		// Get the latest successful deployment on this sanitized branch
		const deployment = await db.query.deployment.findFirst({
			where: {
				projectId: { eq: project.id },
				sanitizedBranch: { eq: sanitizedBranchFromUrl },
				status: { eq: DeploymentStatus.SUCCESS },
			},
			orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
		});

		if (!deployment) {
			const latest = await db.query.deployment.findFirst({
				where: {
					projectId: { eq: project.id },
					sanitizedBranch: { eq: sanitizedBranchFromUrl },
				},
				orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
				columns: { id: true, status: true },
			});
			if (latest && isBuildingStatus(latest.status)) {
				return buildBuildingTarget(latest, project);
			}
			throw new HTTPException(404, {
				message: "Deployment not found",
			});
		}

		const branchCustomDomain = await getDefaultBranchCustomDomain(project);

		return {
			project,
			deploymentId: deployment.id,
			customDomain: branchCustomDomain?.domain,
			production: false,
			logContext: { via: "branch URL" },
		};
	} else if (url.includes("--")) {
		// SHA-based lookup: baseurl--sha. Retries can share a URL, so keep
		// serving a successful build when one already exists.
		const deployment =
			(await db.query.deployment.findFirst({
				where: { url: { eq: url }, status: { eq: DeploymentStatus.SUCCESS } },
				orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
			})) ??
			(await db.query.deployment.findFirst({
				where: { url: { eq: url } },
				orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
			}));

		if (!deployment) {
			throw new HTTPException(404, {
				message: "Deployment not found or not ready yet",
			});
		}

		const project = await db.query.project.findFirst({
			where: { id: { eq: deployment.projectId } },
		});

		if (!project) {
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		if (isBuildingStatus(deployment.status)) {
			return buildBuildingTarget(deployment, project);
		}
		if (deployment.status !== DeploymentStatus.SUCCESS) {
			throw new HTTPException(404, {
				message: "Deployment not found",
			});
		}

		const shaCustomDomain = await getDefaultBranchCustomDomain(project);

		return {
			project,
			deploymentId: deployment.id,
			customDomain: shaCustomDomain?.domain,
			immutable: true,
			production: false,
			logContext: { via: "SHA URL" },
		};
	} else {
		// exact format; production deployment - serve the latest default-branch
		// deployment (preferring `latestDeploymentId` when it points at one)
		const project = await db.query.project.findFirst({
			where: { deploymentUrl: { eq: url } },
		});

		if (!project) {
			logger.warn("Project not found for hostname", { hostname: url });
			throw new HTTPException(404, {
				message: "Project not found",
			});
		}

		const deploymentId = await resolveDefaultBranchDeploymentId(project);
		if (!deploymentId) {
			throw new HTTPException(404, {
				message: "No deployment found for this project",
			});
		}

		const prodCustomDomain = await getDefaultBranchCustomDomain(project);

		return {
			project,
			deploymentId,
			customDomain: prodCustomDomain?.domain,
			production: true,
			logContext: { via: "production URL", hostname: url },
		};
	}
}

/**
 * Resolve a host, refusing projects and organizations that have been deleted.
 *
 * Deleting only soft-deletes them; the rows (and so the host mapping) stay until
 * the builder's cleanup hard-deletes them. Every request, cron, queue, timer and
 * workflow delivery resolves through here, so this is what stops a deleted
 * project's code from running in the meantime.
 */
async function resolveActiveDeploymentTarget(
	url: string,
): Promise<ResolvedTargetOrRedirect | InactiveTarget> {
	const loadedAt = Date.now();
	let target: ResolvedTargetOrRedirect;
	try {
		target = await resolveDeploymentTargetUncached(url);
	} catch (error) {
		if (error instanceof HTTPException && error.status === 404) {
			return { inactive: true, message: error.message };
		}
		throw error;
	}
	const projectId = "project" in target ? target.project.id : target.projectId;

	const activeProject = await db.query.project.findFirst({
		where: {
			id: { eq: projectId },
			status: ProjectStatus.ACTIVE,
			organization: { status: OrganizationStatus.ACTIVE },
		},
		columns: { id: true },
	});

	return activeProject ? { ...target, loadedAt } : { inactive: true };
}

function throwInactiveTarget(target: InactiveTarget): never {
	throw new HTTPException(404, {
		message: target.message ?? "Project not found",
	});
}

/**
 * Resolve a host through the shared SWR target cache. Expects a lowercased
 * host, which is what the cache key (and its invalidation) is built from.
 */
async function getCachedDeploymentTarget(
	normalizedUrl: string,
): Promise<ResolvedTargetOrRedirect | InactiveTarget> {
	if (process.env.E2E_TEST === "true") {
		return await resolveActiveDeploymentTarget(normalizedUrl);
	}

	return await getSWRCache(
		`deployment-resolver-target:${normalizedUrl}`,
		() => resolveActiveDeploymentTarget(normalizedUrl),
		getResolverCacheSeconds(),
	);
}

const DEFAULT_SKEW_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Max age (ms) a pinned deployment stays eligible. Falls back to the default
 * when `PLOY_SKEW_MAX_AGE_MS` is unset or not a finite non-negative number (a
 * bad value must not silently make pins never expire).
 */
function resolveSkewMaxAgeMs(): number {
	const raw = process.env.PLOY_SKEW_MAX_AGE_MS;
	if (!raw) {
		return DEFAULT_SKEW_MAX_AGE_MS;
	}
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0
		? parsed
		: DEFAULT_SKEW_MAX_AGE_MS;
}

/**
 * Skew protection: when a request pins a specific deployment id, resolve to that
 * deployment instead of the host's latest — provided it is a successful, skew-
 * protected deployment on the same project and branch/routing surface the host
 * resolved to, and was created within the max-age window. Otherwise throw 404 so
 * the framework reloads to the latest version.
 *
 * A pin equal to the already-resolved latest deployment is a no-op (and never
 * expires), so clients on the current deployment are unaffected. The pin is also
 * ignored entirely (rather than 404) when the resolved deployment opted out of
 * skew protection, or when the host is an immutable SHA/commit URL that already
 * pins an exact deployment — so those apps may use `?dpl`/`x-deployment-id` for
 * their own purposes and immutable URLs always serve their exact build.
 */
export async function applySkewPin(
	target: ResolvedTarget,
	pin: string | undefined,
): Promise<ResolvedTarget> {
	if (!pin || pin === target.deploymentId) {
		return target;
	}

	// SHA/commit URLs already resolve to one immutable deployment; a pin must not
	// override which deployment that exact URL serves.
	if (target.immutable) {
		return target;
	}

	// Look up the resolved (target) deployment to learn its branch and whether
	// skew protection is enabled for it.
	const targetDeployment = await db.query.deployment.findFirst({
		where: { id: { eq: target.deploymentId } },
		columns: { skewProtection: true, branch: true, sanitizedBranch: true },
	});

	// Opted out: ignore the pin instead of 404-ing so an app that does not use
	// skew protection is never blocked by a stray `?dpl`/`x-deployment-id`.
	if (!targetDeployment?.skewProtection) {
		return target;
	}

	const pinned = await db.query.deployment.findFirst({
		where: {
			id: { eq: pin },
			projectId: { eq: target.project.id },
			// Constrain the pin to the same branch the host resolved to, so a
			// production/custom-domain host (default branch only) cannot be pinned
			// to a preview-branch build, bypassing branch isolation. Distinct branch
			// names can share a sanitized slug, so the slug alone is not enough.
			branch: { eq: targetDeployment.branch },
			sanitizedBranch: { eq: targetDeployment.sanitizedBranch },
			status: { eq: DeploymentStatus.SUCCESS },
			skewProtection: { eq: true },
		},
		columns: { createdAt: true },
	});

	if (!pinned) {
		throw new HTTPException(404, {
			message: "Pinned deployment not found",
		});
	}

	if (Date.now() - pinned.createdAt.getTime() > resolveSkewMaxAgeMs()) {
		throw new HTTPException(404, {
			message: "Pinned deployment expired",
		});
	}

	return {
		...target,
		deploymentId: pin,
		logContext: { ...target.logContext, skewPin: pin },
	};
}

function buildRedirectResult(target: RedirectTarget): ResolvedResult {
	logger.info("Resolved redirect", target.logContext);

	return {
		projectId: target.projectId,
		organizationId: target.organizationId,
		customDomainId: target.customDomainId,
		redirect: target.redirect,
		...requestLogsResult(target),
	};
}

export interface RequestLogsScope {
	deploymentId: string;
	/** Absent only if the project could not be looked up. */
	organizationId?: string;
	/** False also if the setting is unknown or may be outdated. */
	keepsRequestLogs: boolean;
}

function requestLogsScope(
	deploymentId: string,
	organizationId: string,
	source: RequestLogsSource,
): RequestLogsScope {
	return {
		deploymentId,
		organizationId,
		keepsRequestLogs: decideKeepsRequestLogs(source),
	};
}

/**
 * The deployment a host serves and whether its project keeps request logs, or
 * undefined for a host that serves none.
 *
 * The ingest routes need nothing else, and going through the full
 * `resolveDeployment` made every ingested request and log line pay for the
 * project-bindings query — a sixteen-way lateral join whose result was
 * discarded. This stops at the (already cached) target resolution.
 */
export async function resolveHostRequestLogs(
	host: string,
): Promise<(RequestLogsScope & { projectId: string }) | undefined> {
	const target = await getCachedDeploymentTarget(host.toLowerCase());
	if (isInactiveTarget(target) || isRedirectTarget(target)) {
		return undefined;
	}
	const project = isBuildingTarget(target)
		? { ...target, id: target.projectId }
		: { ...target.project, loadedAt: target.loadedAt };
	return {
		projectId: project.id,
		...requestLogsScope(target.deploymentId, project.organizationId, project),
	};
}

/**
 * Whether the project of a deployment keeps request logs. Never throws: what
 * cannot be read counts as "off".
 */
export async function resolveDeploymentRequestLogs(
	deploymentId: string,
): Promise<RequestLogsScope> {
	try {
		const load = async () => {
			const loadedAt = Date.now();
			const deployment = await db.query.deployment.findFirst({
				where: { id: { eq: deploymentId } },
				columns: {},
				with: {
					project: { columns: { organizationId: true, requestLogs: true } },
				},
			});
			return deployment?.project ? { ...deployment.project, loadedAt } : null;
		};
		const project =
			process.env.E2E_TEST === "true"
				? await load()
				: await getSWRCache(
						`deployment-request-logs:${deploymentId}`,
						load,
						getResolverCacheSeconds(),
					);
		if (project) {
			return requestLogsScope(deploymentId, project.organizationId, project);
		}
	} catch (error) {
		logger.warn("Request logs setting unavailable; treating it as off", {
			err: error,
		});
	}
	return { deploymentId, keepsRequestLogs: false };
}

export async function resolveDeployment(
	url: string,
	pin?: string,
): Promise<ResolvedResult> {
	try {
		const _ = new URL("https://" + url);
	} catch {
		throw new HTTPException(400, {
			message: "Invalid URL for resolve deployment, expects hostname",
		});
	}

	// Disable caching in E2E tests to ensure fresh data
	if (process.env.E2E_TEST === "true") {
		const resolved = await resolveActiveDeploymentTarget(url);
		if (isInactiveTarget(resolved)) {
			throwInactiveTarget(resolved);
		}
		decideKeepsRequestLogs(requestLogsSource(resolved));
		if (isRedirectTarget(resolved)) {
			return buildRedirectResult(resolved);
		}
		if (isBuildingTarget(resolved)) {
			return buildBuildingResult(resolved);
		}
		const target = await applySkewPin(resolved, pin);
		return withProjectSettings(
			target,
			await resolveProjectBindings(target.project, target.deploymentId, {
				includeStaticFallback: !target.immutable,
				customDomainId: target.customDomainId,
				customDomain: target.customDomain,
				logContext: target.logContext,
			}),
		);
	}

	const normalizedUrl = url.toLowerCase();
	const resolved = await getCachedDeploymentTarget(normalizedUrl);

	if (isInactiveTarget(resolved)) {
		throwInactiveTarget(resolved);
	}
	decideKeepsRequestLogs(requestLogsSource(resolved));
	// A redirect resolves no deployment, so neither the skew pin nor the
	// binding cache applies.
	if (isRedirectTarget(resolved)) {
		return buildRedirectResult(resolved);
	}
	if (isBuildingTarget(resolved)) {
		return buildBuildingResult(resolved);
	}

	// Apply the pin after the (host-keyed) target cache so pinned and unpinned
	// traffic share the same project resolution; bindings are cached per
	// deployment id below.
	const target = await applySkewPin(resolved, pin);

	return withProjectSettings(
		target,
		await resolveCachedProjectBindings(
			target.project,
			target.deploymentId,
			{
				includeStaticFallback: !target.immutable,
				customDomainId: target.customDomainId,
				customDomain: target.customDomain,
				logContext: target.logContext,
			},
			`deployment-resolver:${normalizedUrl}:${target.deploymentId}`,
		),
	);
}

/** Whether a host of this project requires signing in with Ploy. */
export function requiresDeploymentAccess(
	protection: DeploymentProtection | undefined,
	production: boolean | undefined,
): boolean {
	return (
		protection === DeploymentProtection.ALL ||
		(protection === DeploymentProtection.PREVIEWS && !production)
	);
}

// Applied outside the bindings cache, which is keyed by deployment and would
// otherwise keep a changed setting until the next deploy.
function withProjectSettings(
	target: ResolvedTarget,
	bindings: ResolvedBindings,
): ResolvedResult {
	const result = {
		...bindings,
		immutable: target.immutable,
		...requestLogsResult(requestLogsSource(target)),
	};
	if (
		!requiresDeploymentAccess(
			target.project.deploymentProtection,
			target.production,
		)
	) {
		return result;
	}
	return {
		...result,
		accessProtection: { signInUrl: `${getUiUrl()}/deployment-access` },
	};
}
type ProjectServiceBindingRows = NonNullable<
	Awaited<ReturnType<typeof getProjectWithBindings>>
>["serviceBindings"];

// Called once per static bindings cache fill. A rollback must not expose files
// from newer builds, and distinct branch names can share a sanitized slug.
async function previousStaticAssetDeployment(
	projectId: string,
	current: { createdAt: Date; branch: string; sanitizedBranch: string },
): Promise<ResolvedResult["staticAssetFallback"]> {
	const maxAge = resolveSkewMaxAgeMs();
	if (Date.now() - current.createdAt.getTime() >= maxAge) {
		return undefined;
	}
	const previous = await db.query.deployment.findFirst({
		where: {
			projectId: { eq: projectId },
			branch: { eq: current.branch },
			sanitizedBranch: { eq: current.sanitizedBranch },
			status: { eq: DeploymentStatus.SUCCESS },
			createdAt: { lt: current.createdAt },
		},
		orderBy: { createdAt: "desc" },
		columns: { id: true, createdAt: true, skewProtection: true, kind: true },
	});
	// Never skip an opted-out build to reach further into the history.
	if (!previous?.skewProtection || previous.kind !== "static") {
		return undefined;
	}
	const expiresAt = previous.createdAt.getTime() + maxAge;
	return expiresAt > Date.now()
		? { deploymentId: previous.id, expiresAt }
		: undefined;
}

/**
 * Resolve each declared service binding to the exact deployment the handler
 * invokes for it.
 *
 * Fails closed: a target in another organization, a project that is no longer
 * active, or one without an eligible deployment drops the binding entirely
 * rather than routing somewhere the caller did not ask for. The organization
 * check is the trust boundary — a binding may only ever reach a project the
 * same organization owns.
 */
async function resolveServiceBindings(
	organizationId: string,
	projectId: string,
	rows: ProjectServiceBindingRows,
): Promise<{ bindings: ServiceBinding[]; unavailable: string[] }> {
	const bindings: ServiceBinding[] = [];
	const unavailable: string[] = [];

	for (const row of rows) {
		const target = row.targetProject;

		if (
			!target ||
			target.status !== ProjectStatus.ACTIVE ||
			target.organizationId !== organizationId
		) {
			logger.warn("Dropping service binding with ineligible target", {
				projectId,
				bindingName: row.bindingName,
				targetProjectId: row.targetProjectId,
				reason: !target
					? "target project missing"
					: target.organizationId !== organizationId
						? "target project in another organization"
						: "target project not active",
			});
			unavailable.push(row.bindingName);
			continue;
		}

		const targetDeploymentId = row.targetBranch
			? ((
					await db.query.deployment.findFirst({
						where: {
							projectId: { eq: target.id },
							branch: { eq: row.targetBranch },
							status: { eq: DeploymentStatus.SUCCESS },
						},
						columns: { id: true },
						orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
					})
				)?.id ?? null)
			: await resolveDefaultBranchDeploymentId(target);

		if (!targetDeploymentId) {
			logger.warn("Dropping service binding without a target deployment", {
				projectId,
				bindingName: row.bindingName,
				targetProjectId: target.id,
				targetBranch: row.targetBranch,
			});
			unavailable.push(row.bindingName);
			continue;
		}

		bindings.push({
			bindingName: row.bindingName,
			targetProjectId: target.id,
			targetDeploymentId,
			targetHost: target.deploymentUrl,
		});
	}

	return { bindings, unavailable };
}
export function shouldVerifyCustomDomainOnRequest(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	// A Gateway can forward an arbitrary Host over its fallback certificate.
	return (
		env.EDGE_TLS_ENABLED !== "true" &&
		env.CUSTOM_DOMAIN_VERIFY_ON_REQUEST !== "false"
	);
}
