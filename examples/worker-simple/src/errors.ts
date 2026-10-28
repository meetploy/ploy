// Routes that fail the way real application code fails, so the error issue
// grouping can be exercised against what the runtime actually reports.

interface User {
	profile?: { name: string };
}

function findUser(id: string): User | undefined {
	return id === "known" ? { profile: { name: "Ada" } } : undefined;
}

function readUserName(id: string): string {
	const user = findUser(id) as User;
	return user.profile!.name;
}

function loadOrder(orderId: string): never {
	throw new Error(`Order ${orderId} not found`);
}

class PaymentDeclinedError extends Error {
	override name = "PaymentDeclinedError";
}

function chargeCard(amountCents: number): never {
	throw new PaymentDeclinedError(
		`Card declined for ${amountCents} cents (code 51)`,
	);
}

function parseConfig(raw: string): unknown {
	return JSON.parse(raw);
}

function callPlugin(plugins: Record<string, unknown>, name: string): unknown {
	const plugin = plugins[name] as () => unknown;
	return plugin();
}

async function syncInventory(): Promise<void> {
	await Promise.resolve();
	throw new Error("Inventory sync failed: upstream returned 502");
}

export function handleErrorRoute(
	pathname: string,
	ctx: ExecutionContext,
): Response | Promise<Response> | undefined {
	const [, , scenario, arg] = pathname.split("/");

	switch (scenario) {
		case "cannot-read-undefined":
			return new Response(readUserName(arg ?? "missing"));
		case "not-a-function":
			return Response.json(callPlugin({}, arg ?? "resize"));
		case "reference-error":
			// eslint-disable-next-line @typescript-eslint/ban-ts-comment
			// @ts-ignore deliberately reference an undeclared variable
			// eslint-disable-next-line no-undef
			return new Response(String(undeclaredFeatureFlag));
		case "syntax-error":
			return Response.json(parseConfig("{ invalid json"));
		case "throw-error":
			return loadOrder(arg ?? "1");
		case "custom-error":
			return chargeCard(Number(arg ?? 1999));
		case "throw-string":
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw "rate limit exceeded";
		case "throw-undefined":
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw undefined;
		case "throw-object":
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw { code: "E_QUOTA", detail: "quota exhausted" };
		case "async-throw":
			return syncInventory().then(() => new Response("synced"));
		case "unhandled-rejection":
			ctx.waitUntil(syncInventory());
			return new Response("scheduled", { status: 202 });
		case "console-error":
			try {
				chargeCard(Number(arg ?? 500));
			} catch (error) {
				// eslint-disable-next-line no-console
				console.error("Checkout failed:", error);
			}
			return new Response("handled", { status: 500 });
		case "console-error-string":
			// eslint-disable-next-line no-console
			console.error(`Webhook ${arg ?? "wh_1"} rejected: signature mismatch`);
			return new Response("rejected", { status: 400 });
		default:
			return undefined;
	}
}
