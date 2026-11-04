import { describe, expect, it } from "vitest";

import { snapshotExecutionRequestSigner } from "./execution-request-signer.js";

describe("private execution signer snapshots", () => {
	it.each([false, true])(
		"keeps private access live and hidden with enumerable=%s",
		(enumerable) => {
			let reads = 0;
			let key = "PUBLIC-first";
			let revoked = false;
			const signer = {
				issuerId: "PUBLIC-issuer",
				keyId: "PUBLIC-key",
				get privateKey() {
					reads++;
					if (revoked) {
						throw Error("PUBLIC_REVOKED");
					}
					return key;
				},
			};
			Object.defineProperty(signer, "privateKey", { enumerable });
			const snapshot = snapshotExecutionRequestSigner(signer);
			expect(reads).toBe(0);
			expect(Object.isFrozen(snapshot)).toBe(true);
			expect(
				Object.getOwnPropertyDescriptor(snapshot, "privateKey")?.enumerable,
			).toBe(false);
			expect(JSON.stringify(snapshot)).toBe(
				'{"issuerId":"PUBLIC-issuer","keyId":"PUBLIC-key"}',
			);
			expect(reads).toBe(0);
			signer.issuerId = "PUBLIC-mutated";
			expect(snapshot.issuerId).toBe("PUBLIC-issuer");
			expect(snapshot.privateKey).toBe("PUBLIC-first");
			key = "PUBLIC-current";
			expect(snapshot.privateKey).toBe("PUBLIC-current");
			revoked = true;
			expect(() => snapshot.privateKey).toThrow("PUBLIC_REVOKED");
			expect(reads).toBe(3);
		},
	);
	it("preserves the original receiver for a prototype getter using private fields", () => {
		class Signer {
			public issuerId = "PUBLIC-issuer";
			public keyId = "PUBLIC-key";
			readonly #key = "PUBLIC-receiver-bound";
			public get privateKey() {
				return this.#key;
			}
		}
		const snapshot = snapshotExecutionRequestSigner(new Signer());
		expect(snapshot.privateKey).toBe("PUBLIC-receiver-bound");
		expect(JSON.stringify(snapshot)).not.toContain("PUBLIC-receiver-bound");
	});
});
