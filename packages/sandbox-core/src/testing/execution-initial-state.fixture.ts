import {
	executionInitialStateRequestHash,
	signExecutionInitialStateRequest,
	signExecutionInitialStateResponse,
} from "@/execution-initial-state.js";

import { initialLifecycleFixture } from "./execution-initial-lifecycle.fixture.js";
/** PUBLIC SYNTHETIC Source-owned projection, not an actual database witness or permission. */
export function initialStateFixture(
	intent: "provision" | "start" = "start",
	phase: "registered" | "starting" | "launched" = intent === "provision"
		? "registered"
		: "starting",
) {
	const f = initialLifecycleFixture();
	const input = {
		version: 1,
		authorityClass: "platform-initial-state-request",
		purpose: "execution-initial",
		audience: `phantom:initial-state:${f.trust.backendDeploymentId}:v1`,
		platformIssuerId: "PUBLIC-platform-issuer",
		keyId: "PUBLIC-platform",
		keyRevision: 1,
		registryRevision: 1,
		backendDeploymentId: f.trust.backendDeploymentId,
		intent,
		initial: f.initial,
		nonce: Buffer.alloc(32, intent === "provision" ? 0x61 : 0x62).toString(
			"base64url",
		),
		issuedAt: f.at,
		expiresAt: f.at + 250,
		...(intent === "start" ? { originalStartCommitment: f.commitment } : {}),
	};
	const request = signExecutionInitialStateRequest(input, f.platformPrivate);
	const facts = {
		initial: f.initial,
		initialAgentHash: f.initialAgentHash,
		apiUrl: f.config.apiUrl,
		publicSource: f.config.initialExecution.publicSource,
		authorization: f.authorization,
		phase,
		startingCommitment: phase === "registered" ? null : f.commitment,
	};
	const responseInput = {
		version: 1,
		authorityClass: "backend-initial-state-response",
		purpose: "execution-initial",
		audience: "ploy:execution-initial-state:v1",
		issuerId: f.trust.allocationIssuerId,
		issuerRevision: 1,
		keyId: "PUBLIC-backend",
		keyRevision: 1,
		registryRevision: 1,
		request,
		requestHash: executionInitialStateRequestHash(request),
		nonce: request.nonce,
		issuedAt: f.at + 5,
		expiresAt: f.at + 250,
		facts,
	};
	const response = signExecutionInitialStateResponse(
		responseInput,
		f.backendPrivate,
	);
	const expected = {
		trust: f.trust,
		now: f.at + 10,
		sourceOrigin: f.config.apiUrl,
	};
	return { ...f, input, request, facts, responseInput, response, expected };
}
