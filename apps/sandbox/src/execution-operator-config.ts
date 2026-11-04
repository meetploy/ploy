import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionSignedBytes,
} from "@meetploy/sandbox-core";

export const EXECUTION_ROOT_TRUST_PATH =
	"/execution-backends/root-control-trust";
export const EXECUTION_ROOT_USE_PATH = "/execution-backends/root-control-use";
const operatorSchema = z
	.object({
		operatorOrigin: z
			.string()
			.min(1)
			.max(2048)
			.refine((value) => {
				try {
					const url = new URL(value);
					return (
						url.protocol === "https:" &&
						url.origin === value &&
						!url.username &&
						!url.password
					);
				} catch {
					return false;
				}
			}),
	})
	.strict();
export type ExecutionOperatorConfiguration = Readonly<
	z.infer<typeof operatorSchema>
>;
function unavailable(): never {
	throw new ExecutionAuthorityError("EXECUTION_OPERATOR_UNAVAILABLE");
}
/** SERVER composition input only. Validation cannot establish operator ownership or approve live configuration. No env, caller, Source or AI fallback. */
export function executionOperatorConfiguration(
	raw: unknown,
): ExecutionOperatorConfiguration {
	try {
		if (executionSignedBytes(raw).length > 4096) {
			return unavailable();
		}
		return Object.freeze(operatorSchema.parse(raw));
	} catch {
		return unavailable();
	}
}
/** Fixed read namespace only; never a caller-selected path, action body or execution grant. */
export function executionOperatorReadUrl(
	configuration: ExecutionOperatorConfiguration,
	operation: "trust" | "use",
): string {
	const config = executionOperatorConfiguration(configuration);
	if (operation !== "trust" && operation !== "use") {
		return unavailable();
	}
	return (
		config.operatorOrigin +
		(operation === "trust"
			? EXECUTION_ROOT_TRUST_PATH
			: EXECUTION_ROOT_USE_PATH)
	);
}
