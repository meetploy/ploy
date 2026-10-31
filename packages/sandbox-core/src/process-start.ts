import { createHash } from "node:crypto";

import { shellQuote } from "./docker.js";

export class ProcessStartError extends Error {
	public constructor(
		public readonly code:
			| "invalid_process_id"
			| "process_conflict"
			| "process_uncertain",
		message: string,
	) {
		super(message);
	}
}

export function validateProcessId(processId: string): void {
	if (
		typeof processId !== "string" ||
		!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(processId)
	) {
		throw new ProcessStartError(
			"invalid_process_id",
			"processId must be 1-128 ASCII letters, digits, underscores or hyphens, starting with a letter or digit",
		);
	}
}

/** Filesystem claims survive control-plane restarts, but not loss of the sandbox filesystem. */
export function prepareProcessScript(
	dir: string,
	command: string,
	cwd: string,
	env: Record<string, string>,
	secretEnv: string,
	claimDir: string,
	instanceId: string,
): string {
	const fingerprint = createHash("sha256")
		.update(
			JSON.stringify({
				command,
				cwd,
				env: Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
			}),
		)
		.digest("hex");
	const script = [
		`PROC_DIR=${shellQuote(dir)}`,
		`CLAIM_DIR=$(cat "$PROC_DIR/claim-path") || exit 1`,
		// Never release this persistent claim: an uncertain start must not replay side effects.
		`mkdir "$CLAIM_DIR/launched" 2>/dev/null || exit 0`,
		`echo $$ > "$PROC_DIR/pgid"`,
		secretEnv,
		`sh -c ${shellQuote(command)} > "$PROC_DIR/log" 2>&1`,
		`echo $? > "$PROC_DIR/exit"`,
		"",
	].join("\n");
	return [
		"set -eu",
		"umask 077",
		`dir=${shellQuote(dir)}`,
		`claim=${shellQuote(claimDir)}`,
		`mkdir -p ${shellQuote(claimDir.slice(0, claimDir.lastIndexOf("/")))}`,
		`if mkdir "$claim" 2>/dev/null; then`,
		`  printf '%s' ${shellQuote(fingerprint)} > "$claim/fingerprint"`,
		`  printf '%s' ${shellQuote(instanceId)} > "$claim/instance"`,
		`  : > "$claim/ready"`,
		`else`,
		`  [ -f "$claim/ready" ] || exit 75`,
		`  [ "$(cat "$claim/fingerprint")" = ${shellQuote(fingerprint)} ] || exit 73`,
		`  [ "$(cat "$claim/instance")" = ${shellQuote(instanceId)} ] || exit 76`,
		`fi`,
		`mkdir -p ${shellQuote(dir.slice(0, dir.lastIndexOf("/")))}`,
		`if mkdir "$dir" 2>/dev/null; then`,
		`  (cd "$claim" && pwd -P) > "$dir/claim-path"`,
		`  printf '%s' ${shellQuote(script)} > "$dir/run.sh"`,
		`  printf '%s' ${shellQuote(command)} > "$dir/cmd"`,
		`  printf '%s' ${shellQuote(String(Date.now()))} > "$dir/started"`,
		`  printf '%s' ${shellQuote(fingerprint)} > "$dir/fingerprint"`,
		`else`,
		`  [ -f "$dir/fingerprint" ] || exit 75`,
		`  [ "$(cat "$dir/fingerprint")" = ${shellQuote(fingerprint)} ] || exit 73`,
		`fi`,
	].join("\n");
}
