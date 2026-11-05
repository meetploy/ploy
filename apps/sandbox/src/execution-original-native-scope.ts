import { z } from "zod";

import { createBoatApi } from "./boat-runtime.js";

const reference = z
	.object({
		handle: z.string().min(1).max(256),
		organizationId: z.string().min(1).max(256),
		acceptedDeletionOperationId: z.string().min(1).max(256).optional(),
	})
	.strict();
function unavailable(): never {
	throw Error("EXECUTION_NATIVE_NAMESPACE_UNAVAILABLE");
}
/** Original-resource authentication, NOT current growth authority. Never resolves an alias or reads a fresh grant. */
export async function assertOriginalNativeHandleScope(
	raw: unknown,
): Promise<void> {
	const signal = AbortSignal.timeout(5000),
		started = performance.now();
	const check = () => {
		if (signal.aborted || performance.now() - started >= 5000) {
			unavailable();
		}
	};
	let onAbort = () => {};
	const expired = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(Error("EXECUTION_NATIVE_NAMESPACE_UNAVAILABLE"));
		signal.addEventListener("abort", onAbort, { once: true });
	});
	const work = (async () => {
		try {
			const original = reference.parse(raw),
				api = createBoatApi();
			const me = await api.me({ signal });
			check();
			if (
				!me.ok ||
				!me.user ||
				me.user.accountStatus !== "active" ||
				me.user.suspended !== false ||
				me.user.closed !== false
			) {
				return unavailable();
			}
			const organizations = await api.listOrganizations({ signal });
			check();
			if (!organizations.ok || !Array.isArray(organizations.orgs)) {
				return unavailable();
			}
			const matching = organizations.orgs.filter(
				(org) => org.id === original.organizationId,
			);
			if (
				matching.length !== 1 ||
				!["owner", "member"].includes(matching[0].role)
			) {
				return unavailable();
			}
			// A durably accepted operation may outlive the machine. Its exact handle/id/kind/completion is checked by destroyTracked.
			if (original.acceptedDeletionOperationId) {
				const receipt = await api.getDeletionOperation(
					{ operationId: original.acceptedDeletionOperationId },
					{ signal },
				);
				check();
				if (
					!receipt.operation ||
					receipt.operation.id !== original.acceptedDeletionOperationId ||
					receipt.operation.kind !== "sandbox" ||
					receipt.operation.targetId !== original.handle
				) {
					return unavailable();
				}
				return;
			}
			const resource = await api.get(
				{ sandboxId: original.handle },
				{ signal },
			);
			check();
			if (!resource.ok || resource.sandbox.id !== original.handle) {
				return unavailable();
			}
			const org = matching[0];
			if (resource.sandbox.team) {
				if (
					org.type !== "org" ||
					resource.sandbox.team.id !== original.organizationId
				) {
					return unavailable();
				}
			} else if (
				org.type !== "personal" ||
				me.user.id !== original.organizationId ||
				resource.sandbox.createdById !== original.organizationId
			) {
				return unavailable();
			}
		} catch {
			return unavailable();
		}
	})();
	try {
		await Promise.race([work, expired]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}
