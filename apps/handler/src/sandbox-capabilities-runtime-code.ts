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
 * Runtime module loaded next to every deployment with sandbox bindings. Before
 * an invocation's handler runs, it asks the sandbox service whether its
 * provider enforces a launch TTL (`GET /v1/sandboxes/capabilities`), which the
 * bindings report as `capabilities.launchTtlSeconds`.
 *
 * Only a clear yes counts, and a loaded worker keeps it: the bindings always
 * send the TTL, and the service refuses it if it ever stops enforcing it. A
 * failed answer is never kept, because a loaded worker can outlive any outage.
 * The next request after the pause asks again, and so does every cron run.
 *
 * One question is open at a time, and invocations that arrive meanwhile share
 * it. Each waits on a timer of its own, because the runtime may end the
 * request that asked. For the same reason a question counts as over once its
 * time limit has passed. `waitUntil` lets it outlive that request, so a yes
 * that comes after the wait still counts for the next one.
 */
export const SANDBOX_CAPABILITIES_RUNTIME_CODE = `
let enforcesLaunchTtl = false;
let question;
let requestsWaitUntil = 0;
let overAt = 0;
let askAgainAt = 0;

const capabilities = Object.freeze({
	get launchTtlSeconds() { return enforcesLaunchTtl; },
});

async function askLaunchTtl(service) {
	try {
		const response = await service.fetch("http://sandbox/v1/sandboxes/capabilities", {
			signal: AbortSignal.timeout(${String(SANDBOX_CAPABILITIES_TIMEOUT_MS)}),
		});
		return response.status === 200 && (await response.json())?.launchTtlSeconds === true;
	} catch {
		return false;
	}
}

function openQuestion(service, now) {
	requestsWaitUntil = now + (question ? ${String(SANDBOX_CAPABILITIES_REPEAT_WAIT_MS)} : ${String(SANDBOX_CAPABILITIES_TIMEOUT_MS)});
	overAt = now + ${String(SANDBOX_CAPABILITIES_TIMEOUT_MS)};
	askAgainAt = overAt + ${String(SANDBOX_CAPABILITIES_PAUSE_MS)};
	const asked = askLaunchTtl(service).then((isYes) => {
		if (isYes) {
			enforcesLaunchTtl = true;
		} else if (question === asked) {
			overAt = Date.now();
			askAgainAt = overAt + ${String(SANDBOX_CAPABILITIES_PAUSE_MS)};
		}
	});
	question = asked;
}

export async function sandboxCapabilities(service, ctx, isCron) {
	if (enforcesLaunchTtl) return capabilities;
	const now = Date.now();
	if (now >= overAt && (isCron || now >= askAgainAt)) {
		openQuestion(service, now);
		ctx.waitUntil(question);
	}
	const waitMs = (isCron ? overAt : Math.min(overAt, requestsWaitUntil)) - now;
	if (waitMs > 0) {
		let timer;
		await Promise.race([question, new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
		clearTimeout(timer);
	}
	return capabilities;
}
`;
