import { isReservedVariable } from "@meetploy/shared";

import type { VercelEnv, VercelGitLink, VercelProject } from "@/lib/vercel.js";

/**
 * How well Ploy can run a given Vercel framework today.
 *
 * - `dynamic`: Ploy has a first-class builder for it (server rendering works).
 * - `static`: the framework emits static assets Ploy serves as-is.
 * - `unsupported`: the framework needs a server runtime Ploy does not build
 *   yet. Migration still works, but only the static output will be served, so
 *   the UI warns before starting.
 */
export type FrameworkSupport = "dynamic" | "static" | "unsupported";

export interface FrameworkMapping {
	label: string;
	kind: "static" | "dynamic";
	support: FrameworkSupport;
	/** Shown to the user when support is not `dynamic`. */
	note: string | null;
}

const DYNAMIC_FRAMEWORKS: Record<string, string> = {
	nextjs: "Next.js",
	blitzjs: "Blitz.js",
	nuxtjs: "Nuxt",
};

const STATIC_FRAMEWORKS: Record<string, string> = {
	angular: "Angular",
	astro: "Astro",
	brunch: "Brunch",
	"create-react-app": "Create React App",
	docusaurus: "Docusaurus",
	"docusaurus-2": "Docusaurus 2",
	dojo: "Dojo",
	eleventy: "Eleventy",
	ember: "Ember",
	gatsby: "Gatsby",
	gridsome: "Gridsome",
	hexo: "Hexo",
	hugo: "Hugo",
	"ionic-angular": "Ionic Angular",
	"ionic-react": "Ionic React",
	jekyll: "Jekyll",
	middleman: "Middleman",
	parcel: "Parcel",
	polymer: "Polymer",
	preact: "Preact",
	saber: "Saber",
	scully: "Scully",
	stencil: "Stencil",
	storybook: "Storybook",
	svelte: "Svelte",
	umijs: "UmiJS",
	vite: "Vite",
	vitepress: "VitePress",
	vue: "Vue",
	vuepress: "VuePress",
	zola: "Zola",
};

const UNSUPPORTED_FRAMEWORKS: Record<string, string> = {
	remix: "Remix",
	sveltekit: "SvelteKit",
	"sveltekit-1": "SvelteKit",
	solidstart: "SolidStart",
	redwoodjs: "RedwoodJS",
	sanity: "Sanity Studio",
	nitro: "Nitro",
};

/** Maps a Vercel framework slug onto a Ploy project kind. */
export function mapVercelFramework(framework: string | null): FrameworkMapping {
	if (!framework) {
		return {
			label: "Other",
			kind: "static",
			support: "static",
			note: "No framework detected on Vercel — importing as a static site.",
		};
	}

	const dynamicLabel = DYNAMIC_FRAMEWORKS[framework];
	if (dynamicLabel) {
		return {
			label: dynamicLabel,
			kind: "dynamic",
			support: "dynamic",
			note: null,
		};
	}

	const staticLabel = STATIC_FRAMEWORKS[framework];
	if (staticLabel) {
		return {
			label: staticLabel,
			kind: "static",
			support: "static",
			note: `${staticLabel} builds to static assets, which Ploy serves directly.`,
		};
	}

	const unsupportedLabel = UNSUPPORTED_FRAMEWORKS[framework];
	if (unsupportedLabel) {
		return {
			label: unsupportedLabel,
			kind: "static",
			support: "unsupported",
			note: `Ploy does not build ${unsupportedLabel} server output yet. The migration will import settings and environment variables, but server-rendered routes will not run.`,
		};
	}

	return {
		label: framework,
		kind: "static",
		support: "static",
		note: `Unrecognized framework '${framework}' — importing as a static site. Change the project kind afterwards if it needs a server.`,
	};
}

export interface MigrationBlocker {
	code: "no-git-link" | "not-github";
	message: string;
}

/** Ploy deploys from GitHub, so anything else has to be reconnected by hand. */
export function findMigrationBlocker(
	link: VercelGitLink | null,
): MigrationBlocker | null {
	if (!link) {
		return {
			code: "no-git-link",
			message:
				"This Vercel project has no connected Git repository. Connect it to GitHub on Vercel first, or create the Ploy project manually.",
		};
	}

	if (link.type !== "github") {
		return {
			code: "not-github",
			message: `Ploy deploys from GitHub, but this project is linked to ${link.type}. Push the repository to GitHub first.`,
		};
	}

	return null;
}

/** POSIX environment variable name. Anything else can't be exported into a shell. */
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Vercel injects these at build time; they are meaningless on Ploy. */
const VERCEL_KEY_PREFIXES = ["VERCEL_", "NEXT_PUBLIC_VERCEL_", "TURBO_"];

export interface SkippedEnv {
	key: string;
	reason: string;
}

export interface EnvPlan {
	/** Variables whose values are worth fetching and importing. */
	eligible: VercelEnv[];
	skipped: SkippedEnv[];
}

/** Reported when Vercel refuses to hand a value back. */
export const UNREADABLE_ENV_REASON =
	"Sensitive value — Vercel never returns it, so re-enter it in Ploy";

/**
 * Decides which Vercel environment variables can be carried over, based on
 * their metadata alone. Values are resolved separately: Vercel's list endpoint
 * returns ciphertext, so each value has to be read one variable at a time.
 *
 * Only production values move — preview/development values are branch- or
 * machine-specific and would silently change behaviour if promoted. Anything
 * dropped is reported with a reason rather than disappearing, so the user can
 * re-add it deliberately.
 */
export function planEnvironmentVariables(
	envs: VercelEnv[],
	productionBranch: string | null,
): EnvPlan {
	const eligible: VercelEnv[] = [];
	const skipped: SkippedEnv[] = [];
	const seen = new Set<string>();

	for (const env of envs) {
		if (env.type === "system") {
			skipped.push({
				key: env.key,
				reason: "Vercel system variable",
			});
			continue;
		}

		if (VERCEL_KEY_PREFIXES.some((prefix) => env.key.startsWith(prefix))) {
			skipped.push({
				key: env.key,
				reason: "Vercel-specific variable",
			});
			continue;
		}

		if (!env.target.includes("production")) {
			skipped.push({
				key: env.key,
				reason: `Not a production variable (${env.target.join(", ") || "no environment"})`,
			});
			continue;
		}

		if (
			env.gitBranch &&
			productionBranch &&
			env.gitBranch !== productionBranch
		) {
			skipped.push({
				key: env.key,
				reason: `Scoped to the '${env.gitBranch}' branch`,
			});
			continue;
		}

		if (env.type === "sensitive") {
			skipped.push({ key: env.key, reason: UNREADABLE_ENV_REASON });
			continue;
		}

		if (!ENV_KEY_PATTERN.test(env.key)) {
			skipped.push({
				key: env.key,
				reason: "Unsupported variable name",
			});
			continue;
		}

		if (isReservedVariable(env.key)) {
			skipped.push({ key: env.key, reason: "Set by Ploy" });
			continue;
		}

		if (seen.has(env.key)) {
			skipped.push({
				key: env.key,
				reason: "Duplicate of an already imported variable",
			});
			continue;
		}

		seen.add(env.key);
		eligible.push(env);
	}

	return { eligible, skipped };
}

export interface ImportableEnv {
	key: string;
	value: string;
}

export interface ResolvedEnvPlan {
	importable: ImportableEnv[];
	skipped: SkippedEnv[];
}

/** Vercel rate-limits hard, and a project can carry dozens of variables. */
const ENV_FETCH_CONCURRENCY = 5;

/**
 * Fetches the real value of each eligible variable. `readValue` is injected so
 * the retry/skip behaviour can be tested without touching the network.
 *
 * A variable whose value cannot be read is reported rather than imported —
 * writing back the ciphertext Vercel returns from its list endpoint would give
 * the migrated app a plausible-looking but broken value.
 */
export async function resolveEnvValues(
	eligible: VercelEnv[],
	readValue: (env: VercelEnv) => Promise<string | null>,
): Promise<ResolvedEnvPlan> {
	const results = new Array<ImportableEnv | SkippedEnv>(eligible.length);
	let cursor = 0;

	async function worker(): Promise<void> {
		while (cursor < eligible.length) {
			const index = cursor++;
			const env = eligible[index];
			try {
				const value = await readValue(env);
				results[index] =
					value === null
						? { key: env.key, reason: UNREADABLE_ENV_REASON }
						: { key: env.key, value };
			} catch {
				results[index] = {
					key: env.key,
					reason: "Vercel did not return this value — re-enter it in Ploy",
				};
			}
		}
	}

	await Promise.all(
		Array.from(
			{ length: Math.min(ENV_FETCH_CONCURRENCY, eligible.length) },
			() => worker(),
		),
	);

	const importable: ImportableEnv[] = [];
	const skipped: SkippedEnv[] = [];
	for (const result of results) {
		if ("value" in result) {
			importable.push(result);
		} else {
			skipped.push(result);
		}
	}

	return { importable, skipped };
}

export interface BuildSettings {
	/** Vercel's root directory maps onto Ploy's base directory. */
	baseDirectory: string | null;
	buildCommand: string | null;
	outputDirectory: string | null;
}

/** Normalizes a Vercel path setting into a repo-relative POSIX path. */
function normalizeDirectory(value: string | null): string | null {
	if (!value) {
		return null;
	}
	const trimmed = value
		.trim()
		.replace(/^\.?\/+/, "")
		.replace(/\/+$/, "");
	if (trimmed === "" || trimmed === ".") {
		return null;
	}
	return trimmed;
}

export function mapBuildSettings(project: VercelProject): BuildSettings {
	return {
		baseDirectory: normalizeDirectory(project.rootDirectory),
		buildCommand: project.buildCommand?.trim() || null,
		outputDirectory: normalizeDirectory(project.outputDirectory),
	};
}

/** Vercel's own preview hostnames are not worth reporting as domains to move. */
export function filterCustomDomains(domains: { name: string }[]): string[] {
	return domains
		.map((domain) => domain.name)
		.filter((name) => !name.endsWith(".vercel.app"));
}
