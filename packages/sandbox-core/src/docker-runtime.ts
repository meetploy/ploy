import { Readable } from "node:stream";

/**
 * Default sandbox runtime: one long-lived Docker container per sandbox, backed by
 * a named volume that survives stop/resume. This wraps the `docker.ts` primitives
 * behind the SandboxRuntime interface so SandboxManager stays provider-agnostic.
 */
import { sandboxCapabilities } from "@meetploy/shared";

import {
	containerStartedAt,
	containerState,
	createVolume,
	dockerAvailable,
	execDetached,
	execInContainer,
	removeContainer,
	removeVolume,
	runContainer,
	SANDBOX_PROC_DIR,
	SANDBOX_WORKDIR,
	spawnDockerExec,
	shellQuote,
	stopContainer,
	writeFileInContainer,
	inspectContainerState,
} from "./docker.js";
import { ensureSandboxImage } from "./image.js";
import { defaultLogger, type SandboxLogger } from "./log.js";
import { START_CHECK_TIMEOUT_MS } from "./start-check.js";

import type {
	RuntimeExecOptions,
	RuntimeExecResult,
	RuntimeExecStream,
	RuntimeLaunchSpec,
	SandboxRuntime,
	SandboxRuntimeState,
	SandboxInspectionState,
} from "./runtime.js";

export interface DockerRuntimeOptions {
	logger?: SandboxLogger;
}

/** Adapts a `docker exec` child process to the RuntimeExecStream interface. */
class DockerExecStream implements RuntimeExecStream {
	constructor(private readonly child: ReturnType<typeof spawnDockerExec>) {}

	onStdout(cb: (chunk: Buffer) => void): void {
		this.child.stdout.on("data", (chunk: Buffer) => cb(chunk));
	}

	onStderr(cb: (chunk: Buffer) => void): void {
		this.child.stderr.on("data", (chunk: Buffer) => cb(chunk));
	}

	onClose(cb: () => void): void {
		this.child.on("close", () => cb());
	}

	onError(cb: (error: Error) => void): void {
		this.child.on("error", cb);
	}

	kill(signal?: NodeJS.Signals | number): void {
		this.child.kill(signal as NodeJS.Signals);
	}
}

export class DockerRuntime implements SandboxRuntime {
	readonly name = "docker";
	readonly workdir = SANDBOX_WORKDIR;
	readonly procDir = SANDBOX_PROC_DIR;
	readonly secretEnvFile = "/var/run/ploy/secret.env";
	private readonly logger: SandboxLogger;

	constructor(options: DockerRuntimeOptions = {}) {
		this.logger = options.logger ?? defaultLogger;
	}

	private containerName(id: string): string {
		return `ploy-sbx-${id}`;
	}

	isAvailable(): Promise<boolean> {
		return dockerAvailable(START_CHECK_TIMEOUT_MS);
	}

	async launch(spec: RuntimeLaunchSpec): Promise<string> {
		if (sandboxCapabilities(spec.capabilityProfile).length && !spec.harden) {
			throw new Error(
				"Task supervisor capabilities require hardened sandbox execution",
			);
		}
		await createVolume(spec.volumeName);
		// Remove any stale container with the same name before (re)launching so a
		// suspended/exited instance is recreated fresh against its volume.
		await removeContainer(this.containerName(spec.id));
		await ensureSandboxImage(spec.image, this.logger);
		return await runContainer({
			name: this.containerName(spec.id),
			image: spec.image,
			volumeName: spec.volumeName,
			env: spec.env,
			labels: { "ploy.sandbox": spec.id, "ploy.project": spec.projectId },
			network: spec.network,
			harden: spec.harden,
			capabilityProfile: spec.capabilityProfile,
			resources: spec.resources,
		});
	}

	state(handle: string): Promise<SandboxRuntimeState> {
		return containerState(handle);
	}

	startedAt(handle: string): Promise<Date | null> {
		return containerStartedAt(handle);
	}

	exec(
		handle: string,
		command: string,
		options?: RuntimeExecOptions,
	): Promise<RuntimeExecResult> {
		return execInContainer(handle, command, {
			cwd: options?.cwd,
			env: options?.env,
			onOutput: options?.onOutput
				? (chunk) => options.onOutput?.(chunk)
				: undefined,
			timeoutMs: options?.timeoutMs,
		});
	}

	execStream(
		handle: string,
		command: string,
		options?: Pick<RuntimeExecOptions, "cwd" | "env" | "timeoutMs">,
	): RuntimeExecStream {
		return new DockerExecStream(
			spawnDockerExec(handle, command, {
				cwd: options?.cwd,
				env: options?.env,
				timeoutMs: options?.timeoutMs,
			}),
		);
	}

	execDetached(
		handle: string,
		command: string,
		options?: Pick<RuntimeExecOptions, "cwd" | "env">,
	): Promise<void> {
		return execDetached(handle, command, {
			cwd: options?.cwd,
			env: options?.env,
		});
	}

	writeFile(handle: string, path: string, content: string): Promise<void> {
		return writeFileInContainer(handle, path, content);
	}

	async download(
		handle: string,
		path: string,
		signal?: AbortSignal,
	): Promise<ReadableStream<Uint8Array>> {
		signal?.throwIfAborted();
		const child = spawnDockerExec(handle, `cat ${shellQuote(path)}`);
		const abort = () => {
			child.kill("SIGKILL");
			child.stdout.destroy(new Error("Artifact download aborted"));
		};
		signal?.addEventListener("abort", abort, { once: true });
		child.stderr.resume();
		child.on("error", (error) => child.stdout.destroy(error));
		child.on("close", (code) => {
			signal?.removeEventListener("abort", abort);
			if (code !== 0) {
				child.stdout.destroy(new Error("Artifact download failed"));
			}
		});
		child.stdout.on("close", () => {
			child.kill();
			signal?.removeEventListener("abort", abort);
		});
		return Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
	}

	stop(handle: string): Promise<void> {
		return stopContainer(handle);
	}

	async destroy(handle: string | null, volumeName: string): Promise<void> {
		if (handle) {
			await removeContainer(handle);
		}
		await removeVolume(volumeName);
	}

	public inspectState(handle: string): Promise<SandboxInspectionState> {
		return inspectContainerState(handle);
	}
}
