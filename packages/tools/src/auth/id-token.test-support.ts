import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";

export interface TestIssuer {
	kid: string;
	privateKey: KeyObject;
	/** Fetch serving this issuer's JWKS; counts its calls. */
	fetch: typeof fetch & { calls: number };
	token: (
		claims: Record<string, unknown>,
		header?: Record<string, unknown>,
	) => string;
}

function encode(value: unknown): string {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** An RSA key pair standing in for Google's or Apple's signing keys. */
export function createTestIssuer(kid = "test-key"): TestIssuer {
	const { privateKey, publicKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
	});
	const jwk = {
		...publicKey.export({ format: "jwk" }),
		kid,
		alg: "RS256",
		use: "sig",
	};
	const fetchFn = Object.assign(
		() => {
			fetchFn.calls += 1;
			return Promise.resolve(
				new Response(JSON.stringify({ keys: [jwk] }), {
					headers: {
						"Content-Type": "application/json",
						"Cache-Control": "public, max-age=3600",
					},
				}),
			);
		},
		{ calls: 0 },
	) as unknown as TestIssuer["fetch"];
	return {
		kid,
		privateKey,
		fetch: fetchFn,
		token(claims, header = {}) {
			const data = `${encode({ alg: "RS256", kid, typ: "JWT", ...header })}.${encode(claims)}`;
			const signature = sign("RSA-SHA256", Buffer.from(data), privateKey);
			return `${data}.${signature.toString("base64url")}`;
		},
	};
}

export function nowSeconds(): number {
	return Math.floor(Date.now() / 1000);
}
