/**
 * Commit message markers that always skip the deployment of a push, matched
 * case-insensitively anywhere in the head commit message.
 */
export const DEFAULT_DEPLOY_SKIP_MARKERS = [
	"[skip deploy]",
	"[deploy skip]",
	"[skip ci]",
	"[ci skip]",
	"[skip]",
] as const;

export const MAX_DEPLOY_SKIP_MARKERS = 20;
export const MAX_DEPLOY_SKIP_MARKER_LENGTH = 100;
export const MAX_IGNORED_BRANCHES_PATTERN_LENGTH = 200;

// Bounds the backtracking work of a user-supplied pattern: with at most this
// many unbounded quantifiers and no nested repetition, matching stays
// polynomial in the branch length, which git caps at a few hundred bytes.
const MAX_UNBOUNDED_QUANTIFIERS = 2;
const MAX_BRANCH_LENGTH = 255;

export interface DeploySkipRules {
	/** Regular expression; pushes to a matching branch are not deployed. */
	ignoredBranches?: string | null;
	/** Commit message markers that skip a deployment, on top of the defaults. */
	skipMarkers?: readonly string[] | null;
}

export type DeploySkipReason =
	| { kind: "commit-marker"; marker: string }
	| { kind: "ignored-branch"; pattern: string };

/** Returns the first skip marker the commit message contains, if any. */
export function findDeploySkipMarker(
	commitMessage: string | null | undefined,
	extraMarkers: readonly string[] = [],
): string | null {
	if (!commitMessage) {
		return null;
	}
	const message = commitMessage.toLowerCase();
	for (const marker of [...DEFAULT_DEPLOY_SKIP_MARKERS, ...extraMarkers]) {
		const needle = marker.trim().toLowerCase();
		if (needle && message.includes(needle)) {
			return marker;
		}
	}
	return null;
}

function isRepeatingBrace(pattern: string, index: number): boolean {
	const match = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(index));
	if (!match) {
		return false;
	}
	if (match[2] === undefined) {
		return Number(match[1]) > 1;
	}
	return match[3] === "" || Number(match[3]) > 1;
}

function isUnboundedBrace(pattern: string, index: number): boolean {
	return /^\{\d+,\}/.test(pattern.slice(index));
}

/**
 * Rejects patterns prone to catastrophic backtracking: back-references,
 * repeated groups that themselves repeat or alternate (`(a+)+`, `(a|a)*`),
 * and more than a couple of unbounded quantifiers (`.*.*.*`).
 */
function findUnsafeRegexConstruct(pattern: string): string | null {
	const groups: Array<{ repeats: boolean }> = [];
	let closedGroupRepeats = false;
	let afterGroup = false;
	let unbounded = 0;

	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];

		if (ch === "\\") {
			const next = pattern[i + 1] ?? "";
			if (/[1-9]/.test(next) || next === "k") {
				return "back-references are not supported";
			}
			i++;
			afterGroup = false;
			continue;
		}

		if (ch === "[") {
			i++;
			if (pattern[i] === "^") {
				i++;
			}
			if (pattern[i] === "]") {
				i++;
			}
			while (i < pattern.length && pattern[i] !== "]") {
				if (pattern[i] === "\\") {
					i++;
				}
				i++;
			}
			afterGroup = false;
			continue;
		}

		if (ch === "(") {
			groups.push({ repeats: false });
			afterGroup = false;
			continue;
		}

		if (ch === ")") {
			const group = groups.pop();
			closedGroupRepeats = group?.repeats ?? false;
			if (closedGroupRepeats && groups.length > 0) {
				groups[groups.length - 1].repeats = true;
			}
			afterGroup = true;
			continue;
		}

		const repeats =
			ch === "*" || ch === "+" || (ch === "{" && isRepeatingBrace(pattern, i));
		if (
			ch === "*" ||
			ch === "+" ||
			(ch === "{" && isUnboundedBrace(pattern, i))
		) {
			unbounded++;
		}
		if (repeats && afterGroup && closedGroupRepeats) {
			return "nested repetition such as (a+)+ or (a|b)* is not supported";
		}
		if ((repeats || ch === "|") && groups.length > 0) {
			groups[groups.length - 1].repeats = true;
		}
		afterGroup = false;
	}

	if (unbounded > MAX_UNBOUNDED_QUANTIFIERS) {
		return `use at most ${String(MAX_UNBOUNDED_QUANTIFIERS)} unbounded quantifiers (*, +, {n,})`;
	}
	return null;
}

/** Returns an error message when the ignored-branches pattern is unusable. */
export function validateIgnoredBranchesPattern(pattern: string): string | null {
	if (pattern.trim() === "") {
		return "Ignored branches pattern must not be empty";
	}
	if (pattern.length > MAX_IGNORED_BRANCHES_PATTERN_LENGTH) {
		return `Ignored branches pattern must be at most ${String(MAX_IGNORED_BRANCHES_PATTERN_LENGTH)} characters`;
	}
	try {
		RegExp(pattern);
	} catch (error) {
		return `Ignored branches pattern is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`;
	}
	const unsafe = findUnsafeRegexConstruct(pattern);
	return unsafe ? `Ignored branches pattern is too complex: ${unsafe}` : null;
}

/** Returns an error message when the skip markers are unusable. */
export function validateDeploySkipMarkers(
	markers: readonly string[],
): string | null {
	if (markers.length > MAX_DEPLOY_SKIP_MARKERS) {
		return `At most ${String(MAX_DEPLOY_SKIP_MARKERS)} skip markers are allowed`;
	}
	for (const marker of markers) {
		if (marker.trim() === "") {
			return "Skip markers must not be empty";
		}
		if (marker.length > MAX_DEPLOY_SKIP_MARKER_LENGTH) {
			return `Skip markers must be at most ${String(MAX_DEPLOY_SKIP_MARKER_LENGTH)} characters`;
		}
	}
	return null;
}

/**
 * Whether the branch matches the ignored-branches pattern. Invalid or unsafe
 * patterns never match, so a bad rule can't silently stop all deployments.
 */
export function branchMatchesIgnorePattern(
	branch: string,
	pattern: string | null | undefined,
): boolean {
	if (!pattern || branch.length > MAX_BRANCH_LENGTH) {
		return false;
	}
	if (validateIgnoredBranchesPattern(pattern) !== null) {
		return false;
	}
	return new RegExp(pattern).test(branch);
}

/**
 * Decides whether a push should be deployed. The default commit markers
 * always apply; each rule set (project settings, ploy.yaml) adds its own
 * markers and ignored-branches pattern.
 */
export function getDeploySkipReason({
	branch,
	commitMessage,
	rules = [],
}: {
	branch: string;
	commitMessage: string | null | undefined;
	rules?: readonly DeploySkipRules[];
}): DeploySkipReason | null {
	const marker = findDeploySkipMarker(
		commitMessage,
		rules.flatMap((rule) => rule.skipMarkers ?? []),
	);
	if (marker) {
		return { kind: "commit-marker", marker };
	}
	for (const rule of rules) {
		if (
			rule.ignoredBranches &&
			branchMatchesIgnorePattern(branch, rule.ignoredBranches)
		) {
			return { kind: "ignored-branch", pattern: rule.ignoredBranches };
		}
	}
	return null;
}

export function describeDeploySkipReason(reason: DeploySkipReason): string {
	return reason.kind === "commit-marker"
		? `commit message contains ${reason.marker}`
		: `branch matches ignored branches pattern ${reason.pattern}`;
}
