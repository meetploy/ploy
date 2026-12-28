import { isIP } from "node:net";

export interface PublicationOperation {
	closed: () => void;
	requireIpv6: () => void;
	observeDns: (value: unknown) => void;
	uncertain: () => void;
}

/** Closure receipts concern I/O bookkeeping only, never publication validity. */
export class PublicationAttempt {
	private readonly operations: Array<{ closed: boolean; settled: boolean }> =
		[];
	private ipv6 = false;
	private indeterminate = false;

	public get closed(): boolean {
		return (
			!this.indeterminate &&
			this.operations.every(
				(operation) => operation.closed && operation.settled,
			)
		);
	}

	public get requiresIpv6(): boolean {
		return this.ipv6;
	}

	public requireIpv6(): void {
		this.ipv6 = true;
	}

	public async run<T>(
		operation: (receipt: PublicationOperation) => Promise<T>,
	): Promise<T> {
		const state = { closed: false, settled: false };
		this.operations.push(state);
		const receipt: PublicationOperation = {
			closed: () => {
				state.closed = true;
			},
			requireIpv6: () => {
				this.ipv6 = true;
			},
			uncertain: () => {
				this.indeterminate = true;
			},
			observeDns: (value) => {
				if (
					typeof value !== "object" ||
					value === null ||
					!("Answer" in value) ||
					!Array.isArray(value.Answer)
				) {
					return;
				}
				if (
					value.Answer.some(
						(record: unknown) =>
							typeof record === "object" &&
							record !== null &&
							(("type" in record &&
								[28, 64, 65].includes(Number(record.type))) ||
								("data" in record &&
									typeof record.data === "string" &&
									isIP(record.data) === 6)),
					)
				) {
					this.ipv6 = true;
				}
			},
		};
		try {
			const value = await operation(receipt);
			receipt.observeDns(value);
			// Fulfillment is a complete returned result. Rejection additionally needs an explicit I/O-closure receipt.
			state.closed = true;
			return value;
		} finally {
			state.settled = true;
		}
	}
}
