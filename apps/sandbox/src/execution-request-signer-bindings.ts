import {
	createHash,
	createPrivateKey,
	createPublicKey,
	sign,
	type KeyObject,
} from "node:crypto";

import {
	expectedRequestSignerSchema,
	requestSignerBindingsSchema,
	requestSignerPublicContextSchema,
	requestSignerSelectorSchema,
	type ExpectedRequestSigner,
	type RequestSignerPublicContext,
	type RequestSignerSelector,
} from "@meetploy/sandbox-core/request-signer-bindings";

const FAILURE = "REQUEST_SIGNER_BINDING_UNAVAILABLE";
function deny(): never {
	throw new Error(FAILURE);
}
function json(name: string): unknown {
	const raw = process.env[name];
	if (!raw || Buffer.byteLength(raw, "utf8") > 262144) {
		deny();
	}
	return JSON.parse(raw);
}
function same(a: unknown, b: unknown): boolean {
	if (!a || !b || typeof a !== "object" || typeof b !== "object") {
		return a === b;
	}
	const keys = Object.keys(a).sort();
	return (
		keys.length === Object.keys(b).length &&
		keys.every(
			(k) =>
				Object.hasOwn(b, k) &&
				same(
					(a as Record<string, unknown>)[k],
					(b as Record<string, unknown>)[k],
				),
		)
	);
}
function resolved(
	selector: RequestSignerSelector,
	expected?: ExpectedRequestSigner,
): {
	context: RequestSignerPublicContext;
	privateKey: string;
	keyObject: KeyObject;
} {
	const selected = requestSignerSelectorSchema.parse(selector);
	const registry = requestSignerBindingsSchema.parse(
		json("PLOY_EXECUTION_REQUEST_SIGNER_BINDINGS_JSON"),
	);
	const candidates = registry.bindings.filter(
		(b) =>
			b.key.status === "active" &&
			b.scope.organizationId === selected.organizationId &&
			b.scope.projectId === selected.projectId &&
			(!selected.bindingId || b.bindingId === selected.bindingId) &&
			(!expected ||
				(same(b.scope, expected.scope) &&
					same(b.key, expected.key) &&
					b.requestPrivateKeyRef === expected.requestPrivateKeyRef &&
					(!expected.bindingRevision ||
						b.bindingRevision === expected.bindingRevision))),
	);
	if (candidates.length !== 1) {
		deny();
	}
	const binding = candidates[0];
	const secrets = json("PLOY_EXECUTION_REQUEST_SIGNERS_JSON");
	if (
		!secrets ||
		typeof secrets !== "object" ||
		Array.isArray(secrets) ||
		!Object.hasOwn(secrets, binding.requestPrivateKeyRef)
	) {
		deny();
	}
	const privateKey = (secrets as Record<string, unknown>)[
		binding.requestPrivateKeyRef
	];
	if (typeof privateKey !== "string" || privateKey.length > 4096) {
		deny();
	}
	const keyObject = createPrivateKey(privateKey);
	if (keyObject.asymmetricKeyType !== "ed25519") {
		deny();
	}
	const fingerprint = createHash("sha256")
		.update(createPublicKey(keyObject).export({ type: "spki", format: "der" }))
		.digest("hex");
	if (fingerprint !== binding.key.publicKeySha256) {
		deny();
	}
	const context = requestSignerPublicContextSchema.parse({
		...binding,
		observedAt: Date.now(),
	});
	return { context, privateKey, keyObject };
}
export function readScopedRequestSignerContext(
	selector: RequestSignerSelector,
): RequestSignerPublicContext {
	try {
		return resolved(selector).context;
	} catch {
		return deny();
	}
}
function expectedResolved(value: ExpectedRequestSigner) {
	const expected = expectedRequestSignerSchema.parse(value);
	return resolved(
		{
			organizationId: expected.scope.organizationId,
			projectId: expected.scope.projectId,
			...(expected.bindingId ? { bindingId: expected.bindingId } : {}),
		},
		expected,
	);
}
export function signScopedExecutionRequest(
	expected: ExpectedRequestSigner,
	payload: Uint8Array,
): Buffer {
	try {
		if (
			!(payload instanceof Uint8Array) ||
			payload.byteLength === 0 ||
			payload.byteLength > 262144
		) {
			deny();
		}
		return sign(null, payload, expectedResolved(expected).keyObject);
	} catch {
		return deny();
	}
}
export function loadScopedExecutionRequestSigner(
	expected: ExpectedRequestSigner,
): { context: RequestSignerPublicContext; readonly privateKey: string } {
	try {
		const loaded = expectedResolved(expected);
		return Object.defineProperties(
			{ context: loaded.context },
			{
				privateKey: { value: loaded.privateKey, enumerable: false },
				toJSON: { value: () => loaded.context, enumerable: false },
				[Symbol.for("nodejs.util.inspect.custom")]: {
					value: () => ({ context: loaded.context, privateKey: "[redacted]" }),
					enumerable: false,
				},
			},
		) as { context: RequestSignerPublicContext; readonly privateKey: string };
	} catch {
		return deny();
	}
}
