import {
	buildAiEnv,
	reachableFromContainer,
	SandboxManager,
	type SandboxRecord,
	type SandboxStore,
} from "@meetploy/sandbox-core";

export interface EmulatorSandboxOptions {
	/** Dev AI binding creds (same as the worker AI binding) to inject. */
	ai?: { url?: string; token?: string };
}

/** Default: recreate idle sandbox containers older than 2 hours. */
const DEFAULT_MAX_CONTAINER_AGE_MS = 2 * 60 * 60 * 1000;

/** Max container age before idle recreation; override via SANDBOX_MAX_AGE_MS. */
function resolveMaxContainerAgeMs(): number {
	const raw = process.env.SANDBOX_MAX_AGE_MS;
	if (raw === undefined) {
		return DEFAULT_MAX_CONTAINER_AGE_MS;
	}
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0
		? parsed
		: DEFAULT_MAX_CONTAINER_AGE_MS;
}

/**
 * In-memory sandbox manager for the local emulator. Unlike the control plane it
 * has no Postgres and no network isolation — it "just runs Docker" so
 * env.<binding>.get(id) works under `ploy dev`. The default sandbox image is
 * auto-built from its Dockerfile on first launch.
 */
export function createEmulatorSandboxManager(
	options: EmulatorSandboxOptions = {},
): SandboxManager {
	const records = new Map<string, SandboxRecord>();
	let counter = 0;

	const key = (projectId: string, externalId: string) =>
		`${projectId}:${externalId}`;

	/** Replaces the record if `next` returns one; says whether it did. */
	const change = (
		id: string,
		next: (record: SandboxRecord) => SandboxRecord | undefined,
	): boolean => {
		for (const [mapKey, record] of records) {
			const changed = record.id === id ? next(record) : undefined;
			if (changed) {
				records.set(mapKey, changed);
				return true;
			}
		}
		return false;
	};

	const store: SandboxStore = {
		find(scope) {
			return Promise.resolve(
				records.get(key(scope.projectId, scope.externalId)) ?? null,
			);
		},
		create(scope, init) {
			counter += 1;
			const record: SandboxRecord = {
				id: `emu-${String(counter)}`,
				externalId: scope.externalId,
				containerId: null,
				status: "provisioning",
				volumeName: init.volumeName,
				image: init.image,
				lastActiveAt: new Date(),
			};
			records.set(key(scope.projectId, scope.externalId), record);
			return Promise.resolve(record);
		},
		update(id, patch) {
			for (const [mapKey, record] of records) {
				if (record.id === id) {
					const updated = { ...record, ...patch };
					records.set(mapKey, updated);
					return Promise.resolve(updated);
				}
			}
			throw new Error(`Sandbox record ${id} not found`);
		},
		touch(id) {
			for (const [mapKey, record] of records) {
				if (record.id === id) {
					records.set(mapKey, { ...record, lastActiveAt: new Date() });
					break;
				}
			}
			return Promise.resolve();
		},
		runs: {
			touch(id) {
				return Promise.resolve(
					change(id, (record) =>
						record.status === "running"
							? { ...record, lastActiveAt: new Date() }
							: undefined,
					),
				);
			},
			moveStatus(id, from, to, only) {
				return Promise.resolve(
					change(id, (record) =>
						record.status === from &&
						(!only ||
							record.lastActiveAt.getTime() === only.lastActiveAt.getTime())
							? { ...record, status: to }
							: undefined,
					),
				);
			},
		},
		list() {
			return Promise.resolve([...records.values()]);
		},
	};

	return new SandboxManager({
		store,
		// Recreate an idle sandbox container that has been running longer than this
		// so `ploy dev` picks up a freshly built/pulled image (e.g. after the CLI
		// or its default image was upgraded) instead of reusing a stale container.
		maxContainerAgeMs: resolveMaxContainerAgeMs(),
		// Stream container command output to the `ploy dev` console.
		logExec: process.env.SANDBOX_LOG_EXEC !== "0",
		// No isolation locally; forward the dev AI binding into the container so
		// agents (Empryo) use the same gateway as the worker AI binding.
		prepareLaunch(scope, launch) {
			const env: Record<string, string> = {
				PLOY_SANDBOX_ID: scope.externalId,
				...(launch?.envVars ?? {}),
			};
			const aiUrl =
				launch?.aiUrl ?? options.ai?.url ?? process.env.SANDBOX_AI_URL;
			const aiToken =
				launch?.aiToken ?? options.ai?.token ?? process.env.SANDBOX_AI_TOKEN;
			if (aiUrl) {
				// Rewrite localhost so the URL is reachable from inside the container.
				Object.assign(env, buildAiEnv(reachableFromContainer(aiUrl), aiToken));
			}
			return Promise.resolve({ env });
		},
	});
}
