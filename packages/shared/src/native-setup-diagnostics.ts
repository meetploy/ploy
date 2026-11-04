export const NATIVE_SETUP_DIAGNOSTIC_PHASES = Object.freeze([
	"preflight",
	"privilege_escalation",
	"credential_guard",
	"task_state_guard",
	"platform_check",
	"apt_update",
	"apt_install",
	"node_prepare",
	"node_download",
	"node_verify",
	"node_install",
	"node_version",
	"agent_account",
	"filesystem_layout",
	"package_install",
	"claude_install",
	"opencode_install",
	"runtime_checks",
	"postflight",
	"complete",
] as const);

/** One reviewed producer tuple. Other source/artifact versions remain unknown. */
export const NATIVE_SETUP_DIAGNOSTIC_V1 = Object.freeze({
	producer: "phantom-native-setup-v1",
	prefix: "PHANTOM_NATIVE_SETUP_DIAG_V1 ",
	entrySha256:
		"a1884fe6bfa25b03cebf1cdd33883e9219c46e8fc7b7eb69efdd3e1c07528471",
	bodyName: "setup-boat.sh",
	bodySha256:
		"76938675bd29fc17228fa8c6c8c866b68708851d9137fb0a4cb794113e5dbb30",
	manifestName: "runtime-manifest.json",
	manifestSha256:
		"46e6f8919ba07bc5a80c47a3307df92df95aaae3cc6dc992c795958fdc3a204d",
	runtimeName: "runtime-bundle.mjs",
	runtimeSha256:
		"6263a0256d4e335fcfa59d0df84061a369ee66632a1f3656d4dc3204af736055",
	versionsName: "cli-versions.json",
	versionsSha256:
		"66f9cab9e68364db36875cd1e1eecd49466b9098cb55c8fcbaffd4795bae967d",
} as const);

export interface GuestReportedSetupDiagnostic {
	version: 1;
	kind: "guest-reported";
	producer: typeof NATIVE_SETUP_DIAGNOSTIC_V1.producer;
	sourceSha256: typeof NATIVE_SETUP_DIAGNOSTIC_V1.bodySha256;
	phase: (typeof NATIVE_SETUP_DIAGNOSTIC_PHASES)[number];
	exitCode: number;
}
