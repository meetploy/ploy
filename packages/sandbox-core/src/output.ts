/** Per-stream capture and pending-client-output budget, measured in bytes. */
export const SANDBOX_OUTPUT_LIMIT = 1024 * 1024;

export class SandboxOutputBuffer {
	private value = "";
	private bytes = 0;
	truncated = false;

	append(text: string): string {
		const remaining = SANDBOX_OUTPUT_LIMIT - this.bytes;
		const size = Buffer.byteLength(text);
		if (size <= remaining) {
			this.value += text;
			this.bytes += size;
			return text;
		}
		this.truncated = true;
		if (remaining > 0) {
			// Omit a partial UTF-8 character at the truncation boundary.
			const accepted = new TextDecoder().decode(
				Buffer.from(text).subarray(0, remaining),
				{ stream: true },
			);
			this.value += accepted;
			this.bytes = SANDBOX_OUTPUT_LIMIT;
			return accepted;
		}
		return "";
	}

	toString(): string {
		return this.value;
	}
}

export function enqueueSandboxOutput(
	controller: ReadableStreamDefaultController<Uint8Array>,
	chunk: Uint8Array,
): void {
	if (chunk.byteLength > (controller.desiredSize ?? 0)) {
		throw new Error("Sandbox output exceeded the pending stream buffer limit");
	}
	controller.enqueue(chunk);
}
