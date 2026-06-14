import {
	ensureSandboxImage,
	SandboxManager,
	type SandboxRecord,
	type SandboxStore,
} from "@meetploy/sandbox-core";

/**
 * In-memory sandbox manager for the local emulator. Unlike the control plane it
 * has no Postgres and no network isolation — it "just runs Docker" so
 * `getSandbox()` works under `ploy dev`. The soulforge image is auto-built from
 * its Dockerfile on first launch.
 */
export function createEmulatorSandboxManager(): SandboxManager {
	const records = new Map<string, SandboxRecord>();
	let counter = 0;

	const key = (projectId: string, externalId: string) =>
		`${projectId}:${externalId}`;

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
		touch() {
			return Promise.resolve();
		},
	};

	return new SandboxManager({
		store,
		ensureImage: ensureSandboxImage,
		// No isolation locally; optionally forward AI config to the container.
		prepareLaunch(scope, launch) {
			const env: Record<string, string> = {
				PLOY_SANDBOX_ID: scope.externalId,
				...(launch?.envVars ?? {}),
			};
			const aiUrl = launch?.aiUrl ?? process.env.SANDBOX_AI_URL;
			const aiToken = launch?.aiToken ?? process.env.SANDBOX_AI_TOKEN;
			if (aiUrl) {
				env.PLOY_AI_URL = aiUrl;
				env.ANTHROPIC_BASE_URL = aiUrl;
				if (aiToken) {
					env.PLOY_AI_TOKEN = aiToken;
					env.ANTHROPIC_AUTH_TOKEN = aiToken;
					env.ANTHROPIC_API_KEY = aiToken;
				}
			}
			return Promise.resolve({ env });
		},
	});
}
