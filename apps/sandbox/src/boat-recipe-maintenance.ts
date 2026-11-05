import { randomUUID } from "node:crypto";

import { BOAT_RECIPE_MAINTENANCE_ACTIONS } from "@meetploy/shared";

import {
	BOAT_RECIPE_ARTIFACT_DIR,
	BOAT_RECIPE_MAX_MS,
	BoatRecipeError,
	planBoatSetupRecipe,
	assertBoatRecipeWriteAck,
} from "./boat-recipe.js";
import { observeGuestSetupDiagnostic } from "./boat-setup-diagnostic.js";

import type { BoatRecipeState, BoatSetupRecipe } from "./boat-recipe.js";
import type { BoatApi } from "@boatdev/sdk";
import type {
	BoatRecipeMaintenanceAction,
	BoatRecipeMaintenanceIntent,
	BoatRecipeSetupObservation,
} from "@meetploy/shared";

export interface BoatRecipeMaintenanceContext {
	expiresAt: number;
	leaseUntil: number;
	clock?: () => number;
	/** Actual server lease/version/owner reread, never a caller-supplied permission flag. */
	assertCurrent: () => Promise<void>;
	/** Must durably CAS state before returning; an uncertain checkpoint never permits the next effect. */
	checkpoint: (state: BoatRecipeState) => Promise<void>;
}
export interface BoatRecipeMaintenanceResult {
	state: BoatRecipeState;
	observation: BoatRecipeSetupObservation;
	status: "complete" | "partial" | "unknown" | "waiting";
}
function failure(code: string): never {
	throw new BoatRecipeError(code);
}

/** Dedicated safe operations. This function NEVER calls advance/snapshot/create/resume/cleanup/exec. */
export async function maintainBoatRecipe(
	api: BoatApi,
	recipe: BoatSetupRecipe,
	original: BoatRecipeState,
	action: BoatRecipeMaintenanceAction,
	context: BoatRecipeMaintenanceContext,
): Promise<BoatRecipeMaintenanceResult> {
	if (!BOAT_RECIPE_MAINTENANCE_ACTIONS.includes(action)) {
		failure("boat_recipe_maintenance_invalid_action");
	}
	const now = context.clock ?? Date.now;
	const started = now(),
		monotonic = performance.now();
	const expected = planBoatSetupRecipe(recipe, original.acceptedAt);
	if (
		original.phase !== "setup" ||
		original.operationId !== recipe.operationId ||
		original.recipeHash !== expected.recipeHash ||
		original.templateName !== expected.templateName ||
		!original.sandboxId ||
		!/^bx_[A-Za-z0-9_-]{1,125}$/.test(original.sandboxId) ||
		!Number.isSafeInteger(original.acceptedAt) ||
		original.acceptedAt > started ||
		context.expiresAt !== original.acceptedAt + BOAT_RECIPE_MAX_MS ||
		recipe.artifacts.length !== 4
	) {
		failure("boat_recipe_maintenance_state_mismatch");
	}
	const end = Math.min(context.expiresAt, context.leaseUntil, started + 20000);
	const assertTime = () => {
		const wall = now(),
			elapsed = performance.now() - monotonic;
		if (
			!Number.isSafeInteger(wall) ||
			wall < started ||
			wall >= end ||
			!Number.isFinite(elapsed) ||
			elapsed < 0 ||
			elapsed >= end - started
		) {
			failure("boat_recipe_maintenance_deadline_exceeded");
		}
	};
	const remaining = () => {
		assertTime();
		return Math.floor(
			Math.min(end - now(), end - started - (performance.now() - monotonic)),
		);
	};
	const bounded = async <T>(operation: () => Promise<T>): Promise<T> => {
		const budget = remaining();
		if (budget <= 0) {
			failure("boat_recipe_maintenance_deadline_exceeded");
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const timeout = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new BoatRecipeError("boat_recipe_maintenance_deadline_exceeded"),
						),
					budget,
				);
			});
			return await Promise.race([operation(), timeout]);
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		}
	};
	const sourceContext = context;
	context = {
		...sourceContext,
		assertCurrent: () => bounded(() => sourceContext.assertCurrent()),
		checkpoint: (state) => bounded(() => sourceContext.checkpoint(state)),
	};
	const sourceApi = api;
	api = Object.assign(Object.create(null) as BoatApi, {
		get: (...args: Parameters<BoatApi["get"]>) =>
			bounded(() => {
				const method = sourceApi.get;
				assertTime();
				return Reflect.apply(method, sourceApi, args);
			}),
		writeFile: (...args: Parameters<BoatApi["writeFile"]>) =>
			bounded(() => {
				const method = sourceApi.writeFile;
				assertTime();
				return Reflect.apply(method, sourceApi, args);
			}),
	});
	const current = async () => {
		assertTime();
		await context.assertCurrent();
		assertTime();
	};
	const requestOptions = () => {
		assertTime();
		return {
			signal: AbortSignal.timeout(
				Math.max(
					1,
					Math.floor(
						Math.min(
							end - now(),
							end - started - (performance.now() - monotonic),
						),
					),
				),
			),
		};
	};
	await current();
	let state: BoatRecipeState = {
		...original,
		maintenance: original.maintenance
			? {
					...original.maintenance,
					acknowledgedArtifacts: [
						...original.maintenance.acknowledgedArtifacts,
					],
				}
			: undefined,
	};
	if (
		action !== "setup-observe" &&
		state.maintenance &&
		state.maintenance.status !== "complete"
	) {
		failure("boat_recipe_maintenance_uncertain");
	}
	const get = api.get;
	assertTime();
	const { sandbox } = await Reflect.apply(get, api, [
		{ sandboxId: state.sandboxId },
		requestOptions(),
	]);
	await current();
	if (!sandbox || sandbox.id !== state.sandboxId) {
		failure("boat_recipe_maintenance_sandbox_mismatch");
	}
	const providerState: BoatRecipeSetupObservation["providerState"] = [
		"ready",
		"running",
		"idle",
	].includes(sandbox.state)
		? sandbox.state
		: ["pending", "starting", "creating"].includes(sandbox.state)
			? "pending"
			: ["error", "cancelled", "archived", "archiving", "stopped"].includes(
						sandbox.state,
				  )
				? "unavailable"
				: "unknown";
	const setupStatus: BoatRecipeSetupObservation["setupStatus"] = [
		"pending",
		"running",
		"done",
		"failed",
	].includes(sandbox.setupStatus)
		? sandbox.setupStatus
		: "unknown";
	const observation: BoatRecipeSetupObservation = {
		providerState,
		setupStatus,
		holdsCreatorLogins:
			sandbox.holdsCreatorLogins === false
				? false
				: sandbox.holdsCreatorLogins === true
					? true
					: "unknown",
		exitCode: null,
		guestReported: observeGuestSetupDiagnostic(
			recipe,
			{
				...state,
				artifactsUploaded: state.artifactsUploaded || state.setupGateReleased,
			},
			sandbox,
		),
	};
	if (action === "setup-observe") {
		return {
			state,
			observation,
			status:
				state.maintenance && state.maintenance.status !== "complete"
					? "unknown"
					: "complete",
		};
	}
	if (observation.holdsCreatorLogins !== false) {
		failure("boat_recipe_account_credentials_present");
	}
	if (!["ready", "running", "idle"].includes(providerState)) {
		return { state, observation, status: "waiting" };
	}
	if (setupStatus === "done" || setupStatus === "failed") {
		const acknowledged =
			action === "artifact-upload"
				? state.artifactsStaged === true
				: state.setupGateReleased === true || state.artifactsUploaded === true;
		return {
			state,
			observation,
			status: acknowledged ? "complete" : "waiting",
		};
	}
	if (action === "artifact-upload" && state.artifactsStaged) {
		return { state, observation, status: "complete" };
	}
	if (
		action === "setup-start" &&
		(state.setupGateReleased || state.artifactsUploaded)
	) {
		return { state, observation, status: "complete" };
	}
	if (action === "setup-start" && !state.artifactsStaged) {
		failure("boat_recipe_artifacts_not_staged");
	}
	const intent: BoatRecipeMaintenanceIntent = {
		version: 1,
		id: randomUUID(),
		action,
		status: "intent",
		acknowledgedArtifacts: [],
		gateReleased: false,
	};
	state = { ...state, maintenance: intent };
	// The first provider write is impossible until this exact intent is durably acknowledged.
	await context.checkpoint(state);
	await current();
	try {
		if (action === "artifact-upload") {
			for (const artifact of recipe.artifacts) {
				await current();
				const write = api.writeFile;
				assertTime();
				const acknowledgement = await Reflect.apply(write, api, [
					{
						sandboxId: state.sandboxId,
						fileWriteRequest: {
							path: `${BOAT_RECIPE_ARTIFACT_DIR}/${artifact.name}`,
							content: artifact.contentBase64,
							encoding: "base64",
						},
					},
					requestOptions(),
				]);
				await current();
				assertBoatRecipeWriteAck(
					acknowledgement,
					`${BOAT_RECIPE_ARTIFACT_DIR}/${artifact.name}`,
					"base64",
					artifact.contentBase64,
				);
				state = {
					...state,
					maintenance: {
						...state.maintenance!,
						status: "partial",
						acknowledgedArtifacts: [
							...state.maintenance!.acknowledgedArtifacts,
							artifact.name,
						],
					},
				};
				await context.checkpoint(state);
				await current();
			}
			state = {
				...state,
				artifactsStaged: true,
				maintenance: { ...state.maintenance!, status: "complete" },
			};
		} else {
			await current();
			const write = api.writeFile;
			assertTime();
			const readyAcknowledgement = await Reflect.apply(write, api, [
				{
					sandboxId: state.sandboxId,
					fileWriteRequest: {
						path: `${BOAT_RECIPE_ARTIFACT_DIR}/.ready`,
						content: "ready",
						encoding: "utf8",
					},
				},
				requestOptions(),
			]);
			await current();
			assertBoatRecipeWriteAck(
				readyAcknowledgement,
				`${BOAT_RECIPE_ARTIFACT_DIR}/.ready`,
				"utf8",
				"ready",
			);
			state = {
				...state,
				setupGateReleased: true,
				maintenance: {
					...state.maintenance!,
					status: "complete",
					gateReleased: true,
				},
			};
		}
		await context.checkpoint(state);
		await current();
		return { state, observation, status: "complete" };
	} catch {
		// Persist uncertainty independently of admission time. NEVER retry effects or issue compensation.
		state = {
			...state,
			maintenance: { ...state.maintenance!, status: "unknown" },
		};
		try {
			await context.checkpoint(state);
		} catch {
			/* Initial intent/partial remains durable and blocks replay. */
		}
		return { state, observation, status: "unknown" };
	}
}
