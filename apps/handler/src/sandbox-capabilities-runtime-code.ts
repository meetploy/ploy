/**
 * Time limit of a question to the sandbox service. The first question of a
 * loaded worker and every cron run wait for the answer this long.
 */
export const SANDBOX_CAPABILITIES_TIMEOUT_MS = 2000;

/**
 * Longest a request waits for a later question, counted from its start, so
 * that a service that hangs costs little.
 */
export const SANDBOX_CAPABILITIES_REPEAT_WAIT_MS = 500;

/** How long requests go without asking again after a failed answer. */
export const SANDBOX_CAPABILITIES_PAUSE_MS = 5000;

/**
 * How long a complete answer counts. Whether an organization may choose a
 * machine size can change while a worker stays loaded.
 */
export const SANDBOX_CAPABILITIES_REFRESH_MS = 60_000;

/**
 * Runtime module loaded next to every deployment with sandbox bindings. Before
 * an invocation's handler runs, it asks the sandbox service whether its
 * provider enforces a launch TTL and whether this project may choose a machine
 * size (`GET /v1/sandboxes/capabilities`), which the bindings report as
 * `capabilities.launchTtlSeconds` and `capabilities.launchMachineType`.
 *
 * Only a clear yes counts. A loaded worker keeps the yes to the TTL: the
 * bindings always send both options, and the service refuses one it does not
 * apply. A failed answer is never kept, because a loaded worker can outlive any
 * outage. The next request after the pause asks again, and so does every cron
 * run.
 *
 * Once the TTL is a yes, nothing waits any more. Later questions are only about
 * the size and run beside the invocation that asks: after the pause if there
 * was no answer about it (a service from before the size existed), and after a
 * minute otherwise, because the organization can be allowed or stopped at any
 * time. A question without any answer changes nothing.
 *
 * One question is open at a time, and invocations that arrive meanwhile share
 * it. Each waits on a timer of its own, because the runtime may end the
 * request that asked. For the same reason a question counts as over once its
 * time limit has passed. `waitUntil` lets it outlive that request, so a yes
 * that comes after the wait still counts for the next one.
 */
export const SANDBOX_CAPABILITIES_RUNTIME_CODE = `
let enforcesLaunchTtl = false;
let allowsLaunchMachineType = false;
let question;
let requestsWaitUntil = 0;
let overAt = 0;
let askAgainAt = 0;

const capabilities = Object.freeze({
	get launchTtlSeconds() { return enforcesLaunchTtl; },
	get launchMachineType() { return allowsLaunchMachineType; },
});

// Whether the answer covers everything, so that asking again can wait.
async function askService(service) {
	try {
		const response = await service.fetch("http://sandbox/v1/sandboxes/capabilities", {
			signal: AbortSignal.timeout(${String(SANDBOX_CAPABILITIES_TIMEOUT_MS)}),
		});
		if (response.status !== 200) return false;
		const answer = await response.json();
		if (answer?.launchTtlSeconds === true) enforcesLaunchTtl = true;
		allowsLaunchMachineType = answer?.launchMachineType === true;
		return enforcesLaunchTtl && typeof answer?.launchMachineType === "boolean";
	} catch {
		return false;
	}
}

function openQuestion(service, now) {
	requestsWaitUntil = now + (question ? ${String(SANDBOX_CAPABILITIES_REPEAT_WAIT_MS)} : ${String(SANDBOX_CAPABILITIES_TIMEOUT_MS)});
	overAt = now + ${String(SANDBOX_CAPABILITIES_TIMEOUT_MS)};
	askAgainAt = overAt + ${String(SANDBOX_CAPABILITIES_PAUSE_MS)};
	const asked = askService(service).then((isComplete) => {
		if (question === asked) {
			overAt = Date.now();
			askAgainAt = overAt + (isComplete ? ${String(SANDBOX_CAPABILITIES_REFRESH_MS)} : ${String(SANDBOX_CAPABILITIES_PAUSE_MS)});
		}
	});
	question = asked;
}

export async function sandboxCapabilities(service, ctx, isCron) {
	const now = Date.now();
	if (now >= overAt && ((isCron && !enforcesLaunchTtl) || now >= askAgainAt)) {
		openQuestion(service, now);
		ctx.waitUntil(question);
	}
	if (enforcesLaunchTtl) return capabilities;
	const waitMs = (isCron ? overAt : Math.min(overAt, requestsWaitUntil)) - now;
	if (waitMs > 0) {
		let timer;
		await Promise.race([question, new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
		clearTimeout(timer);
	}
	return capabilities;
}
`;
