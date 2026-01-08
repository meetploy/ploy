import { resolveDeployment } from "@/api.js";
import { formatError } from "@/error.js";
import { handleImageProxy } from "@/image-proxy.js";
import {
	createS3Client,
	getS3Config,
	loadModulesFromFiles,
	MIME_TYPES,
} from "@/load.js";
import { createToken } from "@/token.js";

import type { DatabaseBinding, ResolvedDeployment } from "@/api.js";
import type { S3mini } from "@steebchen/s3mini";

// Queue runtime code bundled as a constant (from runtime/queue-runtime.ts)
// This is inlined to avoid issues with import.meta.url in workerd context
const QUEUE_RUNTIME_CODE = `export function initializeQueue(projectId, serviceUrl) {
	return {
		async send(queueName, payload, options = {}) {
			const response = await fetch(serviceUrl + "/queue/send", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					projectId,
					queueName,
					payload,
					delaySeconds: options.delaySeconds,
				}),
			});
			if (!response.ok) {
				const error = await response.text();
				throw new Error("Queue send failed: " + error);
			}
			return response.json();
		},
		async sendBatch(queueName, messages) {
			const response = await fetch(serviceUrl + "/queue/send-batch", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					projectId,
					queueName,
					messages,
				}),
			});
			if (!response.ok) {
				const error = await response.text();
				throw new Error("Queue sendBatch failed: " + error);
			}
			return response.json();
		},
	};
}

export function initializeWorkflow(projectId, serviceUrl, getWorkflows) {
	return {
		async trigger(workflowName, input) {
			const workflows = getWorkflows();
			const workflow = workflows[workflowName];
			if (!workflow) {
				throw new Error('Workflow "' + workflowName + '" not defined');
			}
			const response = await fetch(serviceUrl + "/workflow/trigger", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					projectId,
					workflowName,
					input,
				}),
			});
			if (!response.ok) {
				const error = await response.text();
				throw new Error("Workflow trigger failed: " + error);
			}
			return response.json();
		},
		async getExecution(executionId) {
			const response = await fetch(serviceUrl + "/workflow/execution/" + executionId);
			if (!response.ok) {
				const error = await response.text();
				throw new Error("Get execution failed: " + error);
			}
			return response.json();
		},
		async cancel(executionId) {
			const response = await fetch(serviceUrl + "/workflow/cancel/" + executionId, {
				method: "POST",
			});
			if (!response.ok) {
				const error = await response.text();
				throw new Error("Cancel execution failed: " + error);
			}
		},
	};
}

// Special error to signal workflow completion or step execution needed
export class StepExecutionPending extends Error {
	constructor(stepName, stepIndex) {
		super("Step " + stepName + " execution pending");
		this.name = "StepExecutionPending";
		this.stepName = stepName;
		this.stepIndex = stepIndex;
	}
}

// Creates a step function for workflow execution
export function createStepFunction(executionId, completedSteps, targetStepIndex) {
	let stepIndex = 0;
	const executedSteps = [];
	let executedStepName = null;
	let executedStepResult = null;

	const step = async (name, fn) => {
		const thisStepIndex = stepIndex++;
		executedSteps.push(name);

		// Check if this step was already completed
		if (thisStepIndex in completedSteps) {
			return completedSteps[thisStepIndex];
		}

		// If this is the step we're supposed to execute
		if (thisStepIndex === targetStepIndex) {
			const result = await fn();
			executedStepName = name;
			executedStepResult = result;
			return result;
		}

		// We've reached an uncompleted step that isn't the target
		throw new StepExecutionPending(name, thisStepIndex);
	};

	return { step, executedSteps, getExecutedStep: () => ({ name: executedStepName, result: executedStepResult }) };
}`;

// DB runtime code bundled as a constant (from runtime/db-runtime.ts)
// This is inlined to avoid issues with import.meta.url in workerd context
const DB_RUNTIME_CODE = `export function initializeDB(databaseId, organizationId, serviceUrl) {
	return {
		prepare(query) {
			let boundParams = [];
			return {
				bind(...values) {
					boundParams = values;
					return this;
				},
				async run() {
					const response = await fetch(serviceUrl, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							databaseId,
							organizationId,
							method: "prepare",
							query,
							params: boundParams,
						}),
					});
					if (!response.ok) {
						const errorText = await response.text();
						throw new Error(\`DB query failed: \${errorText}\`);
					}
					return await response.json();
				},
				async all() {
					return await this.run();
				},
				async first(colName) {
					const result = await this.run();
					if (result.results.length === 0) {
						return null;
					}
					const firstRow = result.results[0];
					if (colName) {
						return firstRow[colName] ?? null;
					}
					return firstRow;
				},
				async raw(options) {
					const result = await this.run();
					const rows = result.results;
					if (rows.length === 0) {
						return [];
					}
					const keys = Object.keys(rows[0]);
					const arrayRows = rows.map((row) => keys.map((key) => row[key]));
					if (options?.columnNames) {
						return [keys, ...arrayRows];
					}
					return arrayRows;
				},
			};
		},
		async dump() {
			const response = await fetch(serviceUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					organizationId,
					method: "dump",
				}),
			});
			if (!response.ok) {
				throw new Error(\`DB dump failed: \${response.statusText}\`);
			}
			return await response.arrayBuffer();
		},
		async batch(statements) {
			const stmts = [];
			for (const stmt of statements) {
				const stmtData = stmt.__db_data;
				if (stmtData) {
					stmts.push(stmtData);
				}
			}
			const response = await fetch(serviceUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					organizationId,
					method: "batch",
					statements: stmts,
				}),
			});
			if (!response.ok) {
				throw new Error(\`DB batch failed: \${response.statusText}\`);
			}
			return await response.json();
		},
		async exec(query) {
			const response = await fetch(serviceUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					organizationId,
					method: "exec",
					query,
				}),
			});
			if (!response.ok) {
				throw new Error(\`DB exec failed: \${response.statusText}\`);
			}
			return await response.json();
		},
	};
}`;

interface CachedValue<T> {
	value: T;
	expiration: number;
}

interface Fetcher {
	fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
}

interface Env {
	loader: {
		get: (id: string, factory: () => Promise<WorkerConfig>) => Worker;
	};
	internal: Fetcher;
	ai: Fetcher;
	outbound: Fetcher;
	s3: Fetcher;
	internet: Fetcher;
	db: Fetcher;
	queue: Fetcher;
	primary: Fetcher;
	tail: any;
	memoryCache: {
		read: <T>(
			key: string,
			factory: (key: string) => Promise<CachedValue<T>>,
		) => Promise<T>;
	};
	S3_BUCKET?: string;
	S3_ENDPOINT?: string;
	S3_REGION?: string;
	S3_ACCESS_KEY_ID?: string;
	S3_SECRET_ACCESS_KEY?: string;
	DB_STORAGE_DIR?: string;
	REGION?: string;
	DB_PRIMARY_REGION?: string;
}

interface WorkerConfig {
	compatibilityDate: string;
	compatibilityFlags: string[];
	mainModule: string;
	modules: Record<string, { js?: string; cjs?: string; data?: ArrayBuffer }>;
	env: Record<string, unknown>;
	globalOutbound: Fetcher;
}

interface Worker {
	getEntrypoint: () => {
		fetch: (request: Request) => Promise<Response>;
	};
}

interface AssetResponse {
	content: ArrayBuffer;
	contentEncoding?: string;
}

async function fetchAssetFromS3(
	s3Client: S3mini,
	assetPath: string,
): Promise<AssetResponse | null> {
	try {
		const response = await s3Client.getObjectResponse(assetPath);
		if (!response) {
			return null;
		}
		const content = await response.arrayBuffer();
		const contentEncoding = response.headers.get("content-encoding");
		return {
			content,
			contentEncoding: contentEncoding || undefined,
		};
	} catch (error) {
		const formattedError = formatError(error);
		// eslint-disable-next-line no-console
		console.error("fetchAssetFromS3 error:", formattedError);
		return null;
	}
}

function generateWrapperCode(
	workerKey: string,
	bindings: DatabaseBinding[],
	organizationId: string,
	projectId: string,
	shouldInjectQueue: boolean,
): string {
	const hasDBBindings = bindings.length > 0;

	const imports: string[] = [];
	if (hasDBBindings) {
		imports.push('import { initializeDB } from "./__ploy_runtime/db-runtime.js";');
	}
	if (shouldInjectQueue) {
		imports.push(
			'import { initializeQueue, initializeWorkflow, createStepFunction, StepExecutionPending } from "./__ploy_runtime/queue-runtime.js";',
		);
	}
	imports.push(`import userWorkerModule from "./${workerKey}";`);

	const initializations: string[] = [];
	if (hasDBBindings) {
		for (const b of bindings) {
			initializations.push(
				`const __PLOY_${b.bindingName} = initializeDB("${b.databaseId}", "${organizationId}", "http://d1/");`,
			);
		}
	}
	if (shouldInjectQueue) {
		initializations.push(`const __PLOY_QUEUE = initializeQueue("${projectId}", "http://queue");`);
		initializations.push(
			`const __PLOY_WORKFLOW = initializeWorkflow("${projectId}", "http://queue", () => userWorkerModule.workflows || {});`,
		);
	}

	const envInjections: string[] = [];
	if (hasDBBindings) {
		for (const b of bindings) {
			envInjections.push(`env.${b.bindingName} = __PLOY_${b.bindingName};`);
		}
	}
	if (shouldInjectQueue) {
		envInjections.push("env.QUEUE = __PLOY_QUEUE;");
		envInjections.push("env.WORKFLOW = __PLOY_WORKFLOW;");
	}

	const envInjectionsStr = envInjections.join("\n\t\t");

	let wrapperCode = `
${imports.join("\n")}

${initializations.join("\n")}

export default {
	async fetch(request, env, ctx) {
		${envInjectionsStr}
		return await userWorkerModule.fetch(request, env, ctx);
	}`;

	if (shouldInjectQueue) {
		wrapperCode += `,

	// Message handler - called by queue service to deliver messages
	async message(event) {
		if (typeof userWorkerModule.message !== 'function') {
			throw new Error('No message handler defined in worker');
		}
		return await userWorkerModule.message(event);
	},

	// Run a workflow step - called by queue service to execute workflow steps
	async runWorkflowStep(workflowName, input, executionId, completedSteps, targetStepIndex, env) {
		const workflows = userWorkerModule.workflows || {};
		const workflowFn = workflows[workflowName];

		if (!workflowFn) {
			throw new Error('Workflow "' + workflowName + '" not defined');
		}

		${envInjectionsStr}

		const { step, executedSteps, getExecutedStep } = createStepFunction(executionId, completedSteps, targetStepIndex);

		const ctx = {
			step,
			input,
			env,
		};

		try {
			const result = await workflowFn(ctx);
			return {
				completed: true,
				output: result,
				stepNames: executedSteps,
			};
		} catch (error) {
			if (error instanceof StepExecutionPending) {
				const executed = getExecutedStep();
				if (executed.name !== null) {
					return {
						completed: false,
						stepResult: executed.result,
						stepName: executed.name,
						stepNames: executedSteps,
					};
				}
				throw new Error('Unexpected workflow state: step "' + error.stepName + '" is pending but no step was executed');
			}
			throw error;
		}
	},

	get workflows() { return userWorkerModule.workflows || {}; }`;
	}

	wrapperCode += `
};`;

	return wrapperCode.trim();
}

// noinspection JSUnusedGlobalSymbols
export default {
	async fetch(event: Request, env: Env, _ctx: unknown): Promise<Response> {
		const url = new URL(event.url);
		const pathname = decodeURIComponent(url.pathname);
		const host = url.hostname;

		if (host.startsWith("localhost")) {
			if (pathname === "/") {
				return new Response("OK");
			}
			return new Response("Not Found", { status: 404 });
		}

		let deployment: ResolvedDeployment | null;
		try {
			// Cache the deployment resolution for 5 seconds
			deployment = await env.memoryCache.read(
				`deployment:${host}`,
				async () => {
					const resolved = await resolveDeployment(host, env.internal);
					return {
						value: resolved,
						expiration: Date.now() + 5000, // 5 seconds TTL
					};
				},
			);
		} catch (error) {
			const formattedError = formatError(error);
			// eslint-disable-next-line no-console
			console.error("Failed to resolve deployment", {
				hostname: host,
				error: formattedError,
			});
			throw new Error("Failed to resolve deployment", { cause: error });
		}

		if (!deployment) {
			return new Response("Deployment not found", { status: 404 });
		}

		const { projectId, deploymentId, projectKind, environmentVariables } =
			deployment;
		let id = `d-${projectId}-${deploymentId}`;
		const fsDir = `sites/${projectId}/${deploymentId}/`;

		// Region-based routing for databases
		const currentRegion = env.REGION || "us-central1";
		const dbPrimaryRegion = env.DB_PRIMARY_REGION || "us-central1";

		// Check if this deployment uses databases
		const databaseBindings = deployment.databaseBindings || [];
		const hasDBBindings = databaseBindings.length > 0;

		// Forward to primary region if deployment uses databases and we're not in primary region
		if (hasDBBindings && currentRegion !== dbPrimaryRegion) {
			// Forward entire request to primary region
			return await env.primary.fetch(event.url, {
				method: event.method,
				headers: event.headers,
				body: event.body,
			});
		}

		// For static projects, serve files directly from the assets directory
		if (projectKind === "static") {
			// Try to serve the requested file
			let filePath = pathname;

			// If no extension, try index.html
			const hasExtension = pathname.includes(".") && !pathname.endsWith("/");
			if (!hasExtension) {
				filePath = pathname.endsWith("/")
					? pathname + "index.html"
					: pathname + "/index.html";
			}

			const s3Config = getS3Config(env);
			if (!s3Config) {
				throw new Error("S3 configuration is required");
			}

			const s3Client = createS3Client(s3Config, env.s3);
			const assetPath = fsDir + "assets" + filePath;
			const asset = await fetchAssetFromS3(s3Client, assetPath);

			if (asset) {
				const ext = filePath.substring(filePath.lastIndexOf("."));
				const contentType = MIME_TYPES[ext] || "application/octet-stream";

				const headers: Record<string, string> = {
					"Content-Type": contentType,
				};

				if (asset.contentEncoding) {
					headers["Content-Encoding"] = asset.contentEncoding;
				}

				return new Response(asset.content, {
					status: 200,
					headers,
				});
			}

			// If the file is not found and no extension, fallback to root index.html (for SPAs)
			if (!hasExtension) {
				const fallbackAssetPath = fsDir + "assets/index.html";
				const fallbackAsset = await fetchAssetFromS3(
					s3Client,
					fallbackAssetPath,
				);

				if (fallbackAsset) {
					const headers: Record<string, string> = {
						"Content-Type": "text/html",
					};

					if (fallbackAsset.contentEncoding) {
						headers["Content-Encoding"] = fallbackAsset.contentEncoding;
					}

					return new Response(fallbackAsset.content, {
						status: 200,
						headers,
					});
				}
			}

			return new Response("Not Found", { status: 404 });
		}

		// For dynamic projects, serve assets if they match specific patterns
		const hasExtension = pathname.includes(".") && !pathname.endsWith("/");

		// Handle Next.js image optimization requests with pass-through proxy
		if (pathname === "/_next/image") {
			const imageUrl = url.searchParams.get("url");
			if (!imageUrl) {
				return new Response("Missing url parameter", { status: 400 });
			}

			return await handleImageProxy({
				imageUrl,
				fsDir,
				env,
			});
		}

		if (pathname.startsWith("/_next/") || hasExtension) {
			const s3Config = getS3Config(env);
			if (!s3Config) {
				throw new Error("S3 configuration is required");
			}

			const s3Client = createS3Client(s3Config, env.s3);
			const assetPath = fsDir + "assets" + pathname;
			const asset = await fetchAssetFromS3(s3Client, assetPath);

			if (asset) {
				const ext = pathname.substring(pathname.lastIndexOf("."));
				const contentType = MIME_TYPES[ext] || "application/octet-stream";

				const headers: Record<string, string> = {
					"Content-Type": contentType,
				};

				if (asset.contentEncoding) {
					headers["Content-Encoding"] = asset.contentEncoding;
				}

				return new Response(asset.content, {
					status: 200,
					headers,
				});
			}
		}

		let worker = env.loader.get(id, async () => {
			const modules = await loadModulesFromFiles(fsDir, env);

			// The bundled worker.js is now loaded directly
			// Find the worker.js module key, fallback to index.js for simple workers
			const workerKey =
				Object.keys(modules).find((key) => key.endsWith("worker.js")) ||
				Object.keys(modules).find((key) => key.endsWith("index.js"));

			if (!workerKey) {
				throw new Error("Bundled worker.js or index.js not found in modules");
			}

			// Only inject DB runtime if in primary region and deployment has database bindings
			const shouldInjectDB = currentRegion === dbPrimaryRegion && hasDBBindings;

			// Queue runtime injection
			const shouldInjectQueue = deployment.usesQueue || false;

			// eslint-disable-next-line no-console
			console.log(
				`[DB] shouldInjectDB=${shouldInjectDB}, currentRegion=${currentRegion}, dbPrimaryRegion=${dbPrimaryRegion}, bindingsCount=${databaseBindings.length}`,
			);

			// eslint-disable-next-line no-console
			console.log(
				`[Queue] shouldInjectQueue=${shouldInjectQueue}, deployment.usesQueue=${deployment.usesQueue}`,
			);

			const needsWrapper = shouldInjectDB || shouldInjectQueue;

			if (needsWrapper) {
				// Add DB runtime if needed
				if (shouldInjectDB) {
					// eslint-disable-next-line no-console
					console.log(
						`[DB] Injecting DB runtime for project ${projectId} with ${databaseBindings.length} bindings`,
					);
					modules["__ploy_runtime/db-runtime.js"] = { js: DB_RUNTIME_CODE };
				}

				// Add Queue runtime if needed
				if (shouldInjectQueue) {
					// eslint-disable-next-line no-console
					console.log(
						`[Queue] Injecting Queue runtime for project ${projectId}`,
					);
					modules["__ploy_runtime/queue-runtime.js"] = {
						js: QUEUE_RUNTIME_CODE,
					};
				}

				// Create wrapper module that initializes all bindings
				const wrapperCode = generateWrapperCode(
					workerKey,
					databaseBindings,
					deployment.organizationId,
					projectId,
					shouldInjectQueue,
				);
				modules["__ploy_wrapper.js"] = { js: wrapperCode };
			}

			return {
				compatibilityDate: "2025-09-15",
				compatibilityFlags: [
					"nodejs_compat",
					"nodejs_als",
					"enable_nodejs_http_modules",
					"enable_nodejs_fs_module",
					"enable_nodejs_vm_module",
					"enable_nodejs_process_v2",
					"enable_nodejs_tty_module",
					"enable_nodejs_punycode_module",
					"experimental",
				],

				allowExperimental: true,
				// Use wrapper as main module if any runtime is injected
				mainModule: needsWrapper ? "__ploy_wrapper.js" : workerKey,

				modules,

				env: {
					...environmentVariables,
					// Base AI URL and separate token for secure billing context
					AI_URL: "http://ai/v1",
					AI_TOKEN: await createToken(projectId, deploymentId),
				},

				// Outbound worker handles AI, D1, Queue routing and internet access
				globalOutbound: env.outbound,

				tails: [env.tail],
			};
		});

		let defaultEntrypoint = worker.getEntrypoint();
		return await defaultEntrypoint.fetch(event);
	},
};
