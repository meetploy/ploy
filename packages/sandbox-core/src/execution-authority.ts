import { createHash, createPublicKey, verify } from "node:crypto";

import canonicalize from "canonicalize";
import { getNodeValue, parseTree } from "jsonc-parser";

import type { Node, ParseError } from "jsonc-parser";

export class ExecutionAuthorityError extends Error {
	public constructor(public readonly code = "EXECUTION_AUTHORITY_INVALID") {
		super(code);
	}
}

function assertUnicode(value: string): void {
	for (let i = 0; i < value.length; i++) {
		const unit = value.charCodeAt(i);
		if (unit >= 0xd800 && unit <= 0xdbff) {
			const next = value.charCodeAt(++i);
			if (!(next >= 0xdc00 && next <= 0xdfff)) {
				throw new ExecutionAuthorityError();
			}
		} else if (unit >= 0xdc00 && unit <= 0xdfff) {
			throw new ExecutionAuthorityError();
		}
	}
}

function assertJsonValue(value: unknown, depth = 0, wireInput = false): void {
	if (depth > 32) {
		throw new ExecutionAuthorityError();
	}
	if (typeof value === "string") {
		assertUnicode(value);
	} else if (typeof value === "number") {
		if (
			!Number.isFinite(value) ||
			(wireInput && Number.isInteger(value) && !Number.isSafeInteger(value))
		) {
			throw new ExecutionAuthorityError();
		}
	} else if (value !== null && typeof value === "object") {
		if (Array.isArray(value)) {
			if (
				Object.getPrototypeOf(value) !== Array.prototype ||
				Reflect.ownKeys(value).length !== value.length + 1
			) {
				throw new ExecutionAuthorityError();
			}
			for (let i = 0; i < value.length; i++) {
				const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
				if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
					throw new ExecutionAuthorityError();
				}
				assertJsonValue(descriptor.value, depth + 1, wireInput);
			}
		} else {
			const prototype: unknown = Object.getPrototypeOf(value);
			if (prototype !== Object.prototype && prototype !== null) {
				throw new ExecutionAuthorityError();
			}
			for (const key of Reflect.ownKeys(value)) {
				if (typeof key !== "string") {
					throw new ExecutionAuthorityError();
				}
				assertUnicode(key);
				const descriptor = Object.getOwnPropertyDescriptor(value, key);
				if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
					throw new ExecutionAuthorityError();
				}
				assertJsonValue(descriptor.value, depth + 1, wireInput);
			}
		}
	} else if (value !== null && typeof value !== "boolean") {
		throw new ExecutionAuthorityError();
	}
}

function assertUniqueProperties(node: Node, depth = 0): void {
	if (depth > 32) {
		throw new ExecutionAuthorityError();
	}
	if (node.type === "object") {
		const names = new Set<string>();
		for (const property of node.children ?? []) {
			const key: unknown = property.children?.[0]?.value;
			const child = property.children?.[1];
			if (typeof key !== "string" || names.has(key) || !child) {
				throw new ExecutionAuthorityError();
			}
			names.add(key);
			assertUnicode(key);
			assertUniqueProperties(child, depth + 1);
		}
	} else {
		for (const child of node.children ?? []) {
			assertUniqueProperties(child, depth + 1);
		}
	}
}

/** Strict I-JSON input; duplicates must be rejected before a JS object loses them. */
export function parseExecutionJson(raw: string): unknown {
	if (Buffer.byteLength(raw, "utf8") > 1024 * 1024) {
		throw new ExecutionAuthorityError();
	}
	try {
		const errors: ParseError[] = [];
		const tree = parseTree(raw, errors, {
			allowTrailingComma: false,
			disallowComments: true,
			allowEmptyContent: false,
		});
		if (!tree || errors.length) {
			throw new ExecutionAuthorityError();
		}
		assertUniqueProperties(tree);
		const value: unknown = getNodeValue(tree);
		assertJsonValue(value, 0, true);
		return value;
	} catch {
		throw new ExecutionAuthorityError();
	}
}

/** RFC8785 is provided by the canonicalize package, not a locale-based serializer. */
export function executionSignedBytes(value: unknown): Buffer {
	assertJsonValue(value);
	const result = canonicalize(value);
	if (typeof result !== "string") {
		throw new ExecutionAuthorityError();
	}
	return Buffer.from(result, "utf8");
}

export function executionCanonicalHash(domain: string, value: unknown): string {
	if (!/^[a-z][a-z0-9-]{0,63}$/.test(domain)) {
		throw new ExecutionAuthorityError();
	}
	return createHash("sha256")
		.update(
			executionSignedBytes({ domain: `ploy-execution:${domain}:v2`, value }),
		)
		.digest("hex");
}

export function verifyExecutionSignature(
	value: unknown,
	signature: string,
	publicKey: string,
): boolean {
	try {
		if (
			!/^[A-Za-z0-9_-]{86}$/.test(signature) ||
			!isCanonicalExecutionPublicKey(publicKey)
		) {
			return false;
		}
		const key = createPublicKey(publicKey);
		if (key.asymmetricKeyType !== "ed25519") {
			return false;
		}
		const decoded = Buffer.from(signature, "base64url");
		return (
			decoded.length === 64 &&
			decoded.toString("base64url") === signature &&
			verify(null, executionSignedBytes(value), key, decoded)
		);
	} catch {
		return false;
	}
}
export function isCanonicalExecutionPublicKey(publicKey: string): boolean {
	if (
		publicKey.length > 4096 ||
		!publicKey.startsWith("-----BEGIN PUBLIC KEY-----\n") ||
		!publicKey.endsWith("-----END PUBLIC KEY-----\n")
	) {
		return false;
	}
	try {
		const key = createPublicKey(publicKey);
		return (
			key.asymmetricKeyType === "ed25519" &&
			key.export({ type: "spki", format: "pem" }).toString() === publicKey
		);
	} catch {
		return false;
	}
}
