import { readExecutionControlPin } from "@meetploy/sandbox-core";

import { loadControllerSigners } from "./execution-controller-service.js";
import { executionLedgerStore } from "./execution-ledger-store.js";

/** Real persisted read-only composition, deliberately unmounted; no caller-selected store, signer or origin. */
export async function readPrivateExecutionControlPin(raw: unknown) {
	return await readExecutionControlPin(raw, {
		store: executionLedgerStore,
		loadSigners: async (issuer) => {
			const signers = await loadControllerSigners(issuer);
			return signers
				? { request: signers.request, snapshot: signers.evidence }
				: null;
		},
	});
}
