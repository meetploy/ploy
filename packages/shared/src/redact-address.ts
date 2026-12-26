/** What a hidden value is replaced by. workerd uses the same word. */
export const REDACTED = "REDACTED";

const SENSITIVE_WORDS = [
	"password",
	"passwd",
	"pass",
	"pwd",
	"token",
	"secret",
	"key",
	"apikey",
	"auth",
	"authorization",
	"code",
	"otp",
	"pin",
	"jwt",
	"session",
	"signature",
	"sig",
	"credential",
	"email",
];
const SENSITIVE_WORD_SET = new Set(SENSITIVE_WORDS);

/**
 * How a name written as one word ends when it is about one of the words above:
 * `projectkey`, `accesstoken`, `jsessionid`.
 */
const SENSITIVE_ENDINGS = [
	...SENSITIVE_WORDS,
	"credentials",
	"emailaddress",
	"sessionid",
	"sessid",
];

/** Ordinary words that end like a sensitive one. Compared as a whole. */
const ORDINARY_WORDS = new Set([
	"monkey",
	"donkey",
	"turkey",
	"hockey",
	"jockey",
	"whiskey",
	"lackey",
	"flunkey",
	"hickey",
	"mickey",
	"hokey",
	"pokey",
	"smokey",
	"malarkey",
	"encode",
	"decode",
	"recode",
	"transcode",
	"unicode",
	"urlencode",
	"urldecode",
	"spin",
	"topspin",
	"backspin",
	"hairpin",
	"dropin",
	"popin",
	"compass",
	"encompass",
	"bypass",
	"trespass",
	"surpass",
	"overpass",
	"underpass",
	"obsession",
	"possession",
	"betoken",
]);

/** A value encoded more often than this is hidden rather than looked into. */
const MAX_DECODED_LAYERS = 5;

interface Edit {
	start: number;
	end: number;
	replacement: string;
}

function isSensitiveWord(word: string): boolean {
	return (
		SENSITIVE_WORD_SET.has(word) ||
		(!ORDINARY_WORDS.has(word) &&
			SENSITIVE_ENDINGS.some((ending) => word.endsWith(ending)))
	);
}

/**
 * Whether a parameter's name says that its value is sensitive.
 *
 * The name is split into words at everything that is not a letter and where
 * the case changes: `newPassword`, `access_token`, `X-Amz-Signature`,
 * `user[email]`, `otp2`. It is sensitive when one of its words is in
 * `SENSITIVE_WORDS`, or is written together with one at its end
 * (`projectkey`) and is not an ordinary word (`monkey`). A word that only
 * starts with one, or has one in the middle, does not count (`keyword`,
 * `passage`, `pinned`).
 */
export function isSensitiveParameterName(name: string): boolean {
	let decoded = name;
	try {
		decoded = decodeURIComponent(name);
	} catch {
		// The caller hides the query when a name cannot be decoded.
	}
	const camel = decoded
		.normalize("NFKC")
		.replace(/(?<=\p{Ll})(?=\p{Lu})/gu, " ");
	// Capitals followed by small letters can be read two ways: `IDToken` is
	// "ID Token", `APIkey` is "API key".
	return [
		camel.replace(/(?<=\p{Lu})(?=\p{Lu}\p{Ll})/gu, " "),
		camel.replace(/(?<=\p{Lu}\p{Lu})(?=\p{Ll})/gu, " "),
	].some((spaced) =>
		spaced
			.toLowerCase()
			.split(/[^\p{L}]+/u)
			.some(isSensitiveWord),
	);
}

function canDecode(name: string): boolean {
	try {
		decodeURIComponent(name);
		return true;
	} catch {
		return false;
	}
}

/** Decode one layer of percent-encoded ASCII and keep where each character was. */
function decodeLayer(
	text: string,
	offsets: number[] | null,
): { text: string; offsets: number[] } {
	const characters: string[] = [];
	const positions: number[] = [];
	const at = (index: number) => (offsets ? offsets[index] : index);
	for (let index = 0; index < text.length; index++) {
		positions.push(at(index));
		const escape =
			text[index] === "%" &&
			/^[0-7][0-9a-f]$/i.test(text.slice(index + 1, index + 3));
		if (escape) {
			characters.push(
				String.fromCharCode(parseInt(text.slice(index + 1, index + 3), 16)),
			);
			index += 2;
		} else {
			characters.push(text[index]);
		}
	}
	positions.push(at(text.length));
	return { text: characters.join(""), offsets: positions };
}

/** `user:password@` in every address inside a value. */
function userInfoEdits(text: string): Edit[] {
	if (!text.includes("@")) {
		return [];
	}
	const edits: Edit[] = [];
	for (const match of text.matchAll(/[^/\\?#]+/g)) {
		const [run] = match;
		const end = run.lastIndexOf("@");
		if (end <= 0) {
			continue;
		}
		const scheme = /(?:^|[^a-z0-9])https?:/i.exec(run.slice(0, end));
		const before = text.slice(Math.max(0, match.index - 8), match.index);
		const start = scheme
			? scheme.index + scheme[0].length
			: /(?:[/\\]{2}|https?:[/\\])$/i.test(before)
				? 0
				: -1;
		if (start >= 0 && start < end) {
			edits.push({
				start: match.index + start,
				end: match.index + end + 1,
				replacement: "",
			});
		}
	}
	return edits;
}

/**
 * What to hide in one layer of a parameter (`name=value`). The value can be an
 * address or a list of parameters itself, separated by `&`, `;`, `?` or `#`.
 */
function layerEdits(text: string, topLevel: boolean): Edit[] {
	const edits = userInfoEdits(text);

	const valueStart = text.indexOf("=") + 1;
	if (
		/^[\0- +]*(?:https?:|[a-z][a-z0-9+.-]*:\/\/|[/\\])/i.test(
			text.slice(valueStart),
		)
	) {
		const fragment = text.indexOf("#", valueStart);
		if (fragment >= 0) {
			edits.push({ start: fragment, end: text.length, replacement: "" });
		}
	}

	let start = 0;
	for (const part of topLevel ? [text] : text.split("&")) {
		const pieces = part.split("=");
		let equals = start - 1;
		for (const [index, piece] of pieces.slice(0, -1).entries()) {
			equals += piece.length + 1;
			// `next=/list?page=2`: past the first `=`, a name starts after the
			// last separator.
			const name = index === 0 ? piece : piece.split(/[;?#/\\]/).at(-1);
			if (name && isSensitiveParameterName(name)) {
				edits.push({
					start: equals + 1,
					end: start + part.length,
					replacement: REDACTED,
				});
				break;
			}
		}
		start += part.length + 1;
	}
	return edits;
}

function applyEdits(text: string, edits: Edit[]): string {
	edits.sort((a, b) => a.start - b.start || b.end - a.end);
	let result = "";
	let position = 0;
	let pending: Edit | null = null;
	const flush = (edit: Edit) => {
		result += text.slice(position, edit.start) + edit.replacement;
		position = edit.end;
	};
	for (const edit of edits) {
		if (pending && edit.start < pending.end) {
			pending = {
				start: pending.start,
				end: Math.max(pending.end, edit.end),
				// Something that is gone needs no word for what it hid.
				replacement: edit.end <= pending.end ? pending.replacement : REDACTED,
			};
			continue;
		}
		if (pending) {
			flush(pending);
		}
		pending = edit;
	}
	if (pending) {
		flush(pending);
	}
	return result + text.slice(position);
}

function redactParameter(parameter: string): string {
	const edits: Edit[] = [];
	let text = parameter;
	let offsets: number[] | null = null;
	for (let layer = 0; ; layer++) {
		for (const { start, end, replacement } of layerEdits(text, layer === 0)) {
			edits.push({
				start: offsets ? offsets[start] : start,
				end: offsets ? offsets[end] : end,
				replacement,
			});
		}
		if (!/%[0-7][0-9a-f]/i.test(text)) {
			break;
		}
		if (layer === MAX_DECODED_LAYERS) {
			return parameter.slice(0, parameter.indexOf("=") + 1) + REDACTED;
		}
		({ text, offsets } = decodeLayer(text, offsets));
	}
	return applyEdits(parameter, edits);
}

function redactQuery(query: string): string {
	const parameters = query.split("&");
	// How an app reads such a name is anyone's guess.
	if (
		parameters.some(
			(parameter) =>
				parameter.includes("=") && !canDecode(parameter.split("=", 1)[0]),
		)
	) {
		return REDACTED;
	}
	return parameters.map(redactParameter).join("&");
}

function redact(address: string): string {
	// The URL parser drops these characters wherever they are.
	const [target] = address.replace(/[\t\n\r]/g, "").split("#", 1);
	const queryStart = target.indexOf("?");
	const head = queryStart < 0 ? target : target.slice(0, queryStart);
	const query =
		queryStart < 0 ? "" : `?${redactQuery(target.slice(queryStart + 1))}`;

	// A leading `//` is a path here (`//name?q=1`), not a host.
	const userInfo =
		/^([\0- ]*https?:[/\\]*)[^/\\]*@/i.exec(head) ??
		/^([\0- ]*[a-z][a-z0-9+.-]*:\/\/)[^/]*@/i.exec(head);
	const visible = userInfo
		? userInfo[1] + head.slice(userInfo[0].length)
		: head;
	// `https://user:pa/ss@host/`, `https://user:pa?ss@host/`: no telling where
	// the password ends.
	if (
		/^[\0- ]*https?:/i.test(visible) &&
		address.includes("@") &&
		!URL.canParse(visible)
	) {
		return REDACTED;
	}
	return visible + query;
}

/**
 * An address, or a path with a query, as it may be stored: the values of
 * sensitive parameters are `REDACTED`, and a name and password before the host
 * and a fragment are gone. Everything else stays byte for byte as it was,
 * including names, order and number of the parameters.
 *
 * - `isSensitiveParameterName` decides by name. A value that is an address or
 *   a list of parameters itself is treated the same way, however often it is
 *   encoded.
 * - `;` separates parameters for some apps and not for others, so a sensitive
 *   value ends only at `&`.
 * - What cannot be read for certain is hidden: the whole query when the name
 *   of a parameter has a broken percent sign, a value encoded too often.
 *
 * It never throws, and redacting twice changes nothing.
 */
export function redactAddress(address: string): string {
	try {
		return redact(address);
	} catch {
		return REDACTED;
	}
}

/**
 * Where a request came from (`Origin`, or a whole `Referer`), as it may be
 * stored: a redacted address without its query.
 */
export function redactOrigin(origin: string): string {
	return redactAddress(origin).split("?", 1)[0];
}

/** `redactAddress` for the addresses inside a text, such as `Invalid URL: /x?token=1`. */
export function redactAddressesInText(text: string): string {
	return text.replace(/[^\s"'`<>]+/g, (run) => {
		const start = Math.max(0, run.search(/https?:|\//i));
		const address = run.slice(start);
		return address.includes("?") || /^https?:.*[@#]/i.test(address)
			? run.slice(0, start) + redactAddress(address)
			: run;
	});
}

/** What the worker wrapper logs a promise rejection with that nobody handled. */
export const UNHANDLED_REJECTION_LOG = "Unhandled rejection:";

/**
 * An uncaught exception or an unhandled rejection without sensitive values in
 * the addresses it names. Any other line is what the app chose to log and
 * stays as it is.
 */
export function redactUncaughtErrorLog<
	T extends { message: unknown[]; metadata?: Record<string, unknown> },
>(log: T): T {
	const exception = log.metadata?.exception;
	if (!exception && log.message[0] !== UNHANDLED_REJECTION_LOG) {
		return log;
	}
	return {
		...log,
		message: log.message.map((part) =>
			typeof part === "string" ? redactAddressesInText(part) : part,
		),
		...(typeof exception === "object" &&
			exception !== null &&
			"message" in exception &&
			typeof exception.message === "string" && {
				metadata: {
					...log.metadata,
					exception: {
						...exception,
						message: redactAddressesInText(exception.message),
					},
				},
			}),
	};
}
