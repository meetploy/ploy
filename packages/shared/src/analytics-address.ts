/**
 * Reduces the addresses in product analytics events to their origin, path and
 * campaign parameters.
 */

const CAMPAIGN_PARAMETERS = new Set([
	"gclid",
	"gbraid",
	"wbraid",
	"fbclid",
	"msclkid",
	"ttclid",
	"twclid",
	"li_fat_id",
	"ref",
	// PostHog reads these from the stored landing address too, for the
	// `$initial_*` and `$session_entry_*` properties and the channel type.
	"gad_source",
	"gclsrc",
	"dclid",
	"igshid",
	"rdt_cid",
	"epik",
	"qclid",
	"sccid",
	"irclid",
	"mc_cid",
]);

/** Properties PostHog fills from address parameters that are not kept. */
const DROPPED_PROPERTY = /(?:^|_)(?:ph_keyword|_kx)$/;

const ADDRESS_ATTRIBUTE = /^(?:attr__(?:href|action|src|formaction)|href)$/;

/**
 * Routes whose next path segment is a credential. The names of our own script
 * files repeat the route ("join/[token]/page-<hash>.js") and stay readable.
 */
const SECRET_SEGMENT =
	/\/(join|invitations|reset-password|verify-email)\/(?!\[|%5B|[a-z]+-[\da-f]{8,}\.js)[^/?#\s"<>]+/gi;

const WHOLE_ADDRESS = /^(?:[a-z][a-z0-9+.-]*:\/\/|mailto:)\S*$/i;
const WHOLE_PATH = /^\/\S*$/;
const EMBEDDED_ADDRESS =
	/(?:\b[a-z][a-z0-9+.-]{0,20}:\/\/|\bmailto:)[^\s"<>]+/gi;
const EMBEDDED_PATH = /(^|[\s"'(=,])(\/[^\s"<>]*)/g;

/** Replay events hold the page's DOM (2, 3) or addresses and logs (4, 5, 6). */
const REPLAY_EVENTS_WITH_ADDRESSES = new Set<unknown>([4, 5, 6]);

/** What PostHog keeps in local storage and a cookie, and sends for flags. */
const STORED_PROPERTIES = [
	"$initial_person_info",
	"$initial_referrer_info",
	"$initial_campaign_params",
	"$client_session_props",
	"$stored_person_properties",
];

interface AnalyticsEvent {
	event: string;
	properties: Record<string, unknown>;
	$set?: Record<string, unknown>;
	$set_once?: Record<string, unknown>;
}

interface AnalyticsStore {
	props: Record<string, unknown>;
	register: (properties: Record<string, unknown>) => unknown;
}

interface AnalyticsClient {
	persistence?: AnalyticsStore;
	sessionPersistence?: AnalyticsStore;
	on: (event: "eventCaptured", callback: () => void) => unknown;
	onSessionId: (callback: () => void) => unknown;
}

function isKeptParameter(name: string): boolean {
	return name.startsWith("utm_") || CAMPAIGN_PARAMETERS.has(name);
}

/** An address inside a kept value loses its own parameters. */
function cleanQuery(query: string, isNested: boolean): string {
	const kept = new URLSearchParams();
	if (!isNested) {
		for (const [name, value] of new URLSearchParams(query)) {
			if (isKeptParameter(name)) {
				kept.append(name, cleanText(value, true));
			}
		}
	}
	return kept.toString();
}

function hideSecretSegments(path: string): string {
	return path.replace(SECRET_SEGMENT, "/$1/redacted");
}

function reduceAddress(address: string, isNested: boolean): string {
	let url: URL;
	try {
		url = new URL(address);
	} catch {
		return "";
	}
	const before = url.href;
	const query = url.search.slice(1);
	const cleanedQuery = cleanQuery(query, isNested);
	// Keep the spelling of a query that loses nothing, but not a bare "?".
	if (!query || cleanedQuery !== new URLSearchParams(query).toString()) {
		url.search = cleanedQuery;
	}
	url.hash = "";
	url.username = "";
	url.password = "";
	url.pathname = hideSecretSegments(url.pathname);
	return url.href === before ? address : url.href;
}

/**
 * Returns the origin, path and campaign parameters of an absolute address, and
 * an empty string for anything that is not one. Never throws.
 */
export function cleanAddress(address: string): string {
	return reduceAddress(address, false);
}

/** Like `cleanAddress`, for an address that may be relative to the page. */
function cleanReference(reference: string, isNested = false): string {
	const trimmed = reference.trim();
	if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
		return reduceAddress(trimmed, isNested);
	}
	if (/^[\\/]{2}/.test(trimmed)) {
		return reduceAddress(`https:${trimmed}`, isNested).slice("https:".length);
	}
	const [path = "", query = ""] = (trimmed.split("#")[0] ?? "").split(
		/\?(.*)/s,
	);
	const cleanedQuery = cleanQuery(query, isNested);
	return `${hideSecretSegments(path)}${cleanedQuery && `?${cleanedQuery}`}`;
}

function cleanText(text: string, isNested = false): string {
	if (WHOLE_ADDRESS.test(text)) {
		return reduceAddress(text, isNested);
	}
	if (WHOLE_PATH.test(text)) {
		return cleanReference(text, isNested);
	}
	return hideSecretSegments(
		text
			.replace(EMBEDDED_ADDRESS, (address) => reduceAddress(address, isNested))
			.replace(
				EMBEDDED_PATH,
				(_match, before: string, path: string) =>
					`${before}${cleanReference(path, isNested)}`,
			),
	);
}

function cleanString(value: string, key: string): string {
	return ADDRESS_ATTRIBUTE.test(key) ? cleanReference(value) : cleanText(value);
}

/** PostHog's `a.class:attr__href="…"nth-child="1";div:…` format. */
function cleanElementsChain(chain: string): string {
	return cleanText(
		chain.replace(
			/([\w-]{1,64})="((?:\\"|[^"])*)"/g,
			(_match, name: string, value: string) => {
				const cleaned = cleanString(value.replaceAll('\\"', '"'), name);
				return `${name}="${cleaned.replaceAll('"', '\\"')}"`;
			},
		),
	);
}

function cleanValue(value: unknown, key = ""): unknown {
	if (typeof value === "string") {
		return key === "$elements_chain"
			? cleanElementsChain(value)
			: cleanString(value, key);
	}
	if (Array.isArray(value)) {
		return value.map((item) => cleanValue(item, key));
	}
	if (value && Object.getPrototypeOf(value) === Object.prototype) {
		return cleanProperties(value as Record<string, unknown>);
	}
	return value;
}

function cleanProperties(
	properties: Record<string, unknown>,
): Record<string, unknown> {
	const cleaned = new Map<string, unknown>();
	for (const [name, value] of Object.entries(properties)) {
		if (DROPPED_PROPERTY.test(name)) {
			continue;
		}
		// Heatmaps are keyed by address, so two keys can become the same.
		const key = cleanText(name);
		const previous = cleaned.get(key);
		const next = cleanValue(value, name);
		cleaned.set(
			key,
			Array.isArray(previous) && Array.isArray(next)
				? [...(previous as unknown[]), ...(next as unknown[])]
				: next,
		);
	}
	return Object.fromEntries(cleaned);
}

/**
 * The DOM in a session replay is partly compressed and needs its stylesheet and
 * image addresses to play back, so only the other replay events are cleaned.
 */
function cleanReplay(
	properties: Record<string, unknown>,
): Record<string, unknown> {
	const { $snapshot_data: data, ...rest } = properties;
	const cleanReplayEvent = (event: unknown) =>
		REPLAY_EVENTS_WITH_ADDRESSES.has((event as { type?: unknown } | null)?.type)
			? cleanValue(event)
			: event;
	return {
		...cleanProperties(rest),
		$snapshot_data: Array.isArray(data)
			? data.map(cleanReplayEvent)
			: cleanReplayEvent(data),
	};
}

/** `before_send` for PostHog: cleans every address in an event. */
export function cleanAnalyticsEvent<T extends AnalyticsEvent>(
	event: T | null,
): T | null {
	if (!event) {
		return null;
	}
	return {
		...event,
		properties:
			event.event === "$snapshot"
				? cleanReplay(event.properties)
				: cleanProperties(event.properties),
		...(event.$set && { $set: cleanProperties(event.$set) }),
		...(event.$set_once && { $set_once: cleanProperties(event.$set_once) }),
	};
}

function cleanStore(store: AnalyticsStore | undefined, names: string[]): void {
	for (const name of names) {
		const stored = store?.props[name];
		if (!store || !stored) {
			continue;
		}
		const cleaned = cleanValue(stored, name);
		if (JSON.stringify(cleaned) !== JSON.stringify(stored)) {
			store.register({ [name]: cleaned });
		}
	}
}

/**
 * For PostHog's `loaded` callback. PostHog stores the landing address and the
 * referrer and sends them with the request for feature flags, which does not
 * pass `before_send`. It writes them while capturing an event or starting a
 * session, so they are cleaned right after both.
 */
export function keepStoredAddressesClean(client: AnalyticsClient): void {
	const clean = () => {
		cleanStore(client.persistence, STORED_PROPERTIES);
		cleanStore(client.sessionPersistence, ["$referrer"]);
	};
	clean();
	client.onSessionId(clean);
	client.on("eventCaptured", clean);
}
