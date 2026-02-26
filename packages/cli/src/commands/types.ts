import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";

import { type PloyConfig, readPloyConfig } from "@meetploy/tools/cli";

interface TsConfig {
	include?: string[];
	[key: string]: unknown;
}

async function updateTsConfigInclude(
	cwd: string,
	outputPath: string,
): Promise<boolean> {
	const tsconfigPath = join(cwd, "tsconfig.json");

	try {
		const content = await readFile(tsconfigPath, "utf-8");
		const tsconfig = JSON.parse(content) as TsConfig;

		// Initialize include array if it doesn't exist
		if (!tsconfig.include) {
			tsconfig.include = [];
		}

		// Check if the output path is already in include
		if (tsconfig.include.includes(outputPath)) {
			return false;
		}

		// Add the output path to include
		tsconfig.include.push(outputPath);

		// Write back with proper formatting (tabs for indentation)
		await writeFile(tsconfigPath, JSON.stringify(tsconfig, null, "\t") + "\n");
		return true;
	} catch (error) {
		if (error && typeof error === "object" && "code" in error) {
			if (error.code === "ENOENT") {
				// tsconfig.json doesn't exist, skip
				return false;
			}
		}
		// For other errors (like JSON parse errors), log warning but continue
		console.warn(`Warning: Could not update tsconfig.json: ${error}`);
		return false;
	}
}

interface TypesCommandOptions {
	output?: string;
}

// Web platform type declarations for workerd environments without "dom" lib.
// Modeled after @cloudflare/workers-types — classes are constructable.
const WEB_PLATFORM_TYPES = `
	// --- Supporting types ---
	type HeadersInit = Headers | Record<string, string> | [string, string][];
	type BodyInit =
		| string
		| ArrayBuffer
		| ArrayBufferView
		| Blob
		| FormData
		| URLSearchParams
		| ReadableStream;
	type RequestInfo = string | Request | URL;
	type RequestRedirect = "follow" | "error" | "manual";
	type RequestMode = "navigate" | "same-origin" | "no-cors" | "cors";
	type RequestCredentials = "omit" | "same-origin" | "include";
	type RequestCache =
		| "default"
		| "no-store"
		| "reload"
		| "no-cache"
		| "force-cache"
		| "only-if-cached";
	type ReferrerPolicy =
		| ""
		| "no-referrer"
		| "no-referrer-when-downgrade"
		| "same-origin"
		| "origin"
		| "strict-origin"
		| "origin-when-cross-origin"
		| "strict-origin-when-cross-origin"
		| "unsafe-url";
	type ResponseType =
		| "basic"
		| "cors"
		| "default"
		| "error"
		| "opaque"
		| "opaqueredirect";
	type FormDataEntryValue = string | File;

	interface RequestInit {
		method?: string;
		headers?: HeadersInit;
		body?: BodyInit | null;
		redirect?: RequestRedirect;
		mode?: RequestMode;
		credentials?: RequestCredentials;
		cache?: RequestCache;
		referrerPolicy?: ReferrerPolicy;
		integrity?: string;
		keepalive?: boolean;
		signal?: AbortSignal | null;
	}

	interface ResponseInit {
		status?: number;
		statusText?: string;
		headers?: HeadersInit;
	}

	interface BlobPropertyBag {
		type?: string;
		endings?: "native" | "transparent";
	}

	interface FilePropertyBag extends BlobPropertyBag {
		lastModified?: number;
	}

	// --- Core Web API classes ---

	class Headers {
		constructor(init?: HeadersInit);
		append(name: string, value: string): void;
		delete(name: string): void;
		get(name: string): string | null;
		has(name: string): boolean;
		set(name: string, value: string): void;
		forEach(
			callback: (value: string, name: string, parent: Headers) => void,
		): void;
		entries(): IterableIterator<[string, string]>;
		keys(): IterableIterator<string>;
		values(): IterableIterator<string>;
		[Symbol.iterator](): IterableIterator<[string, string]>;
	}

	class URL {
		constructor(url: string | URL, base?: string | URL);
		hash: string;
		host: string;
		hostname: string;
		href: string;
		readonly origin: string;
		password: string;
		pathname: string;
		port: string;
		protocol: string;
		search: string;
		readonly searchParams: URLSearchParams;
		username: string;
		toString(): string;
		toJSON(): string;
	}

	class URLSearchParams {
		constructor(
			init?:
				| string
				| URLSearchParams
				| Record<string, string>
				| [string, string][],
		);
		append(name: string, value: string): void;
		delete(name: string): void;
		get(name: string): string | null;
		getAll(name: string): string[];
		has(name: string): boolean;
		set(name: string, value: string): void;
		sort(): void;
		toString(): string;
		forEach(
			callback: (
				value: string,
				name: string,
				parent: URLSearchParams,
			) => void,
		): void;
		entries(): IterableIterator<[string, string]>;
		keys(): IterableIterator<string>;
		values(): IterableIterator<string>;
		[Symbol.iterator](): IterableIterator<[string, string]>;
	}

	class Blob {
		constructor(blobParts?: BlobPart[], options?: BlobPropertyBag);
		readonly size: number;
		readonly type: string;
		arrayBuffer(): Promise<ArrayBuffer>;
		bytes(): Promise<Uint8Array>;
		slice(start?: number, end?: number, contentType?: string): Blob;
		text(): Promise<string>;
		stream(): ReadableStream;
	}
	type BlobPart = string | ArrayBuffer | ArrayBufferView | Blob;

	class File extends Blob {
		constructor(
			fileBits: BlobPart[],
			fileName: string,
			options?: FilePropertyBag,
		);
		readonly lastModified: number;
		readonly name: string;
	}

	class FormData {
		constructor();
		append(name: string, value: string | Blob, fileName?: string): void;
		delete(name: string): void;
		get(name: string): FormDataEntryValue | null;
		getAll(name: string): FormDataEntryValue[];
		has(name: string): boolean;
		set(name: string, value: string | Blob, fileName?: string): void;
		forEach(
			callback: (
				value: FormDataEntryValue,
				name: string,
				parent: FormData,
			) => void,
		): void;
		entries(): IterableIterator<[string, FormDataEntryValue]>;
		keys(): IterableIterator<string>;
		values(): IterableIterator<FormDataEntryValue>;
		[Symbol.iterator](): IterableIterator<[string, FormDataEntryValue]>;
	}

	class AbortController {
		readonly signal: AbortSignal;
		abort(reason?: unknown): void;
	}

	class AbortSignal extends EventTarget {
		static abort(reason?: unknown): AbortSignal;
		static timeout(milliseconds: number): AbortSignal;
		readonly aborted: boolean;
		readonly reason: unknown;
		throwIfAborted(): void;
		onabort: ((this: AbortSignal, ev: Event) => unknown) | null;
	}

	class TextEncoder {
		readonly encoding: "utf-8";
		encode(input?: string): Uint8Array;
		encodeInto(
			input: string,
			dest: Uint8Array,
		): { read: number; written: number };
	}

	interface TextDecoderOptions {
		fatal?: boolean;
		ignoreBOM?: boolean;
	}

	interface TextDecodeOptions {
		stream?: boolean;
	}

	class TextDecoder {
		constructor(label?: string, options?: TextDecoderOptions);
		readonly encoding: string;
		readonly fatal: boolean;
		readonly ignoreBOM: boolean;
		decode(input?: ArrayBuffer | ArrayBufferView, options?: TextDecodeOptions): string;
	}

	// --- Request & Response classes ---

	class Request {
		constructor(input: RequestInfo, init?: RequestInit);
		readonly method: string;
		readonly url: string;
		readonly headers: Headers;
		readonly redirect: RequestRedirect;
		readonly signal: AbortSignal;
		readonly integrity: string;
		readonly keepalive: boolean;
		readonly mode: RequestMode;
		readonly credentials: RequestCredentials;
		readonly cache: RequestCache;
		readonly referrerPolicy: ReferrerPolicy;
		readonly body: ReadableStream | null;
		readonly bodyUsed: boolean;
		clone(): Request;
		arrayBuffer(): Promise<ArrayBuffer>;
		bytes(): Promise<Uint8Array>;
		text(): Promise<string>;
		json<T = unknown>(): Promise<T>;
		formData(): Promise<FormData>;
		blob(): Promise<Blob>;
	}

	class Response {
		constructor(body?: BodyInit | null, init?: ResponseInit);
		readonly status: number;
		readonly statusText: string;
		readonly headers: Headers;
		readonly ok: boolean;
		readonly redirected: boolean;
		readonly url: string;
		readonly type: ResponseType;
		readonly body: ReadableStream | null;
		readonly bodyUsed: boolean;
		clone(): Response;
		arrayBuffer(): Promise<ArrayBuffer>;
		bytes(): Promise<Uint8Array>;
		text(): Promise<string>;
		json<T = unknown>(): Promise<T>;
		formData(): Promise<FormData>;
		blob(): Promise<Blob>;
		static json(data: unknown, init?: ResponseInit): Response;
		static redirect(url: string | URL, status?: number): Response;
		static error(): Response;
	}

	// --- Streams ---

	interface ReadableStreamReadResult<T> {
		done: boolean;
		value: T;
	}

	interface ReadableStreamDefaultReader<R = unknown> {
		readonly closed: Promise<undefined>;
		cancel(reason?: unknown): Promise<void>;
		read(): Promise<ReadableStreamReadResult<R>>;
		releaseLock(): void;
	}

	interface ReadableStreamDefaultController<R = unknown> {
		readonly desiredSize: number | null;
		close(): void;
		enqueue(chunk?: R): void;
		error(reason?: unknown): void;
	}

	interface UnderlyingSource<R = unknown> {
		start?: (controller: ReadableStreamDefaultController<R>) => void | Promise<void>;
		pull?: (controller: ReadableStreamDefaultController<R>) => void | Promise<void>;
		cancel?: (reason?: unknown) => void | Promise<void>;
		type?: undefined;
	}

	interface QueuingStrategy<T = unknown> {
		highWaterMark?: number;
		size?: (chunk: T) => number;
	}

	class ReadableStream<R = unknown> {
		constructor(
			underlyingSource?: UnderlyingSource<R>,
			strategy?: QueuingStrategy<R>,
		);
		readonly locked: boolean;
		cancel(reason?: unknown): Promise<void>;
		getReader(): ReadableStreamDefaultReader<R>;
		pipeThrough<T>(
			transform: ReadableWritablePair<T, R>,
			options?: StreamPipeOptions,
		): ReadableStream<T>;
		pipeTo(
			destination: WritableStream<R>,
			options?: StreamPipeOptions,
		): Promise<void>;
		tee(): [ReadableStream<R>, ReadableStream<R>];
		values(options?: { preventCancel?: boolean }): AsyncIterableIterator<R>;
		[Symbol.asyncIterator](options?: {
			preventCancel?: boolean;
		}): AsyncIterableIterator<R>;
	}

	interface WritableStreamDefaultWriter<W = unknown> {
		readonly closed: Promise<undefined>;
		readonly desiredSize: number | null;
		readonly ready: Promise<undefined>;
		abort(reason?: unknown): Promise<void>;
		close(): Promise<void>;
		releaseLock(): void;
		write(chunk?: W): Promise<void>;
	}

	interface WritableStreamDefaultController {
		readonly signal: AbortSignal;
		error(reason?: unknown): void;
	}

	interface UnderlyingSink<W = unknown> {
		start?: (controller: WritableStreamDefaultController) => void | Promise<void>;
		write?: (
			chunk: W,
			controller: WritableStreamDefaultController,
		) => void | Promise<void>;
		close?: () => void | Promise<void>;
		abort?: (reason?: unknown) => void | Promise<void>;
		type?: undefined;
	}

	class WritableStream<W = unknown> {
		constructor(
			underlyingSink?: UnderlyingSink<W>,
			strategy?: QueuingStrategy<W>,
		);
		readonly locked: boolean;
		abort(reason?: unknown): Promise<void>;
		close(): Promise<void>;
		getWriter(): WritableStreamDefaultWriter<W>;
	}

	interface ReadableWritablePair<R = unknown, W = unknown> {
		readable: ReadableStream<R>;
		writable: WritableStream<W>;
	}

	interface StreamPipeOptions {
		preventClose?: boolean;
		preventAbort?: boolean;
		preventCancel?: boolean;
		signal?: AbortSignal;
	}

	interface TransformStreamDefaultController<O = unknown> {
		readonly desiredSize: number | null;
		enqueue(chunk?: O): void;
		error(reason?: unknown): void;
		terminate(): void;
	}

	interface Transformer<I = unknown, O = unknown> {
		start?: (
			controller: TransformStreamDefaultController<O>,
		) => void | Promise<void>;
		transform?: (
			chunk: I,
			controller: TransformStreamDefaultController<O>,
		) => void | Promise<void>;
		flush?: (
			controller: TransformStreamDefaultController<O>,
		) => void | Promise<void>;
	}

	class TransformStream<I = unknown, O = unknown> {
		constructor(
			transformer?: Transformer<I, O>,
			writableStrategy?: QueuingStrategy<I>,
			readableStrategy?: QueuingStrategy<O>,
		);
		readonly readable: ReadableStream<O>;
		readonly writable: WritableStream<I>;
	}

	// --- Crypto ---

	interface CryptoKey {
		readonly type: string;
		readonly extractable: boolean;
		readonly algorithm: object;
		readonly usages: string[];
	}

	interface CryptoKeyPair {
		publicKey: CryptoKey;
		privateKey: CryptoKey;
	}

	interface JsonWebKey {
		kty: string;
		use?: string;
		key_ops?: string[];
		alg?: string;
		ext?: boolean;
		crv?: string;
		x?: string;
		y?: string;
		d?: string;
		n?: string;
		e?: string;
		p?: string;
		q?: string;
		dp?: string;
		dq?: string;
		qi?: string;
		oth?: { r: string; d: string; t: string }[];
		k?: string;
	}

	interface SubtleCrypto {
		encrypt(
			algorithm: object,
			key: CryptoKey,
			data: ArrayBuffer | ArrayBufferView,
		): Promise<ArrayBuffer>;
		decrypt(
			algorithm: object,
			key: CryptoKey,
			data: ArrayBuffer | ArrayBufferView,
		): Promise<ArrayBuffer>;
		sign(
			algorithm: object,
			key: CryptoKey,
			data: ArrayBuffer | ArrayBufferView,
		): Promise<ArrayBuffer>;
		verify(
			algorithm: object,
			key: CryptoKey,
			signature: ArrayBuffer | ArrayBufferView,
			data: ArrayBuffer | ArrayBufferView,
		): Promise<boolean>;
		digest(
			algorithm: object | string,
			data: ArrayBuffer | ArrayBufferView,
		): Promise<ArrayBuffer>;
		generateKey(
			algorithm: object,
			extractable: boolean,
			keyUsages: string[],
		): Promise<CryptoKey | CryptoKeyPair>;
		deriveKey(
			algorithm: object,
			baseKey: CryptoKey,
			derivedKeyType: object,
			extractable: boolean,
			keyUsages: string[],
		): Promise<CryptoKey>;
		deriveBits(
			algorithm: object,
			baseKey: CryptoKey,
			length: number,
		): Promise<ArrayBuffer>;
		importKey(
			format: string,
			keyData: JsonWebKey | ArrayBuffer | ArrayBufferView,
			algorithm: object,
			extractable: boolean,
			keyUsages: string[],
		): Promise<CryptoKey>;
		exportKey(format: string, key: CryptoKey): Promise<JsonWebKey | ArrayBuffer>;
		wrapKey(
			format: string,
			key: CryptoKey,
			wrappingKey: CryptoKey,
			wrapAlgorithm: object,
		): Promise<ArrayBuffer>;
		unwrapKey(
			format: string,
			wrappedKey: ArrayBuffer | ArrayBufferView,
			unwrappingKey: CryptoKey,
			unwrapAlgorithm: object,
			unwrappedKeyAlgorithm: object,
			extractable: boolean,
			keyUsages: string[],
		): Promise<CryptoKey>;
	}

	interface Crypto {
		readonly subtle: SubtleCrypto;
		getRandomValues<T extends ArrayBufferView>(array: T): T;
		randomUUID(): string;
	}
	var crypto: Crypto;

	// --- Console ---

	interface Console {
		log(...data: unknown[]): void;
		warn(...data: unknown[]): void;
		error(...data: unknown[]): void;
		info(...data: unknown[]): void;
		debug(...data: unknown[]): void;
		trace(...data: unknown[]): void;
		dir(item: unknown, options?: object): void;
		dirxml(...data: unknown[]): void;
		table(tabularData: unknown, properties?: string[]): void;
		time(label?: string): void;
		timeEnd(label?: string): void;
		timeLog(label?: string, ...data: unknown[]): void;
		count(label?: string): void;
		countReset(label?: string): void;
		group(...data: unknown[]): void;
		groupCollapsed(...data: unknown[]): void;
		groupEnd(): void;
		clear(): void;
		assert(condition?: boolean, ...data: unknown[]): void;
	}
	var console: Console;

	// --- Timers & Utilities ---

	function setTimeout(callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): number;
	function clearTimeout(id: number | undefined): void;
	function setInterval(callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): number;
	function clearInterval(id: number | undefined): void;
	function queueMicrotask(callback: () => void): void;
	function structuredClone<T>(value: T, options?: { transfer?: Transferable[] }): T;
	function atob(data: string): string;
	function btoa(data: string): string;
	function fetch(input: RequestInfo, init?: RequestInit): Promise<Response>;

	// --- Events (minimal, for AbortSignal) ---

	class Event {
		constructor(type: string, eventInitDict?: EventInit);
		readonly type: string;
		readonly bubbles: boolean;
		readonly cancelable: boolean;
		readonly defaultPrevented: boolean;
		readonly timeStamp: number;
		preventDefault(): void;
		stopPropagation(): void;
		stopImmediatePropagation(): void;
	}

	interface EventInit {
		bubbles?: boolean;
		cancelable?: boolean;
		composed?: boolean;
	}

	interface EventListenerOptions {
		capture?: boolean;
	}

	interface AddEventListenerOptions extends EventListenerOptions {
		once?: boolean;
		passive?: boolean;
		signal?: AbortSignal;
	}

	type EventListenerOrEventListenerObject =
		| ((event: Event) => void)
		| { handleEvent(event: Event): void };

	class EventTarget {
		addEventListener(
			type: string,
			listener: EventListenerOrEventListenerObject | null,
			options?: AddEventListenerOptions | boolean,
		): void;
		removeEventListener(
			type: string,
			listener: EventListenerOrEventListenerObject | null,
			options?: EventListenerOptions | boolean,
		): void;
		dispatchEvent(event: Event): boolean;
	}
`;

function generateEnvType(config: PloyConfig): string {
	const properties: string[] = [];

	// Add env vars as vars: { KEY: string; ... }
	if (config.env && Object.keys(config.env).length > 0) {
		const varProps = Object.keys(config.env)
			.map((key) => `\t\t${key}: string;`)
			.join("\n");
		properties.push(`\tvars: {\n${varProps}\n\t};`);
	}

	// Add AI_URL and AI_TOKEN if ai: true is set
	if (config.ai) {
		properties.push("\tAI_URL: string;");
		properties.push("\tAI_TOKEN: string;");
	}

	// Add database bindings
	if (config.db) {
		for (const bindingName of Object.keys(config.db)) {
			properties.push(`\t${bindingName}: D1Database;`);
		}
	}

	// Add queue bindings
	if (config.queue) {
		for (const bindingName of Object.keys(config.queue)) {
			properties.push(`\t${bindingName}: QueueBinding;`);
		}
	}

	// Add cache bindings
	if (config.cache) {
		for (const bindingName of Object.keys(config.cache)) {
			properties.push(`\t${bindingName}: CacheBinding;`);
		}
	}

	// Add state bindings
	if (config.state) {
		for (const bindingName of Object.keys(config.state)) {
			properties.push(`\t${bindingName}: StateBinding;`);
		}
	}

	// Add workflow bindings
	if (config.workflow) {
		for (const bindingName of Object.keys(config.workflow)) {
			properties.push(`\t${bindingName}: WorkflowBinding;`);
		}
	}

	// Add file storage bindings
	if (config.fs) {
		for (const bindingName of Object.keys(config.fs)) {
			properties.push(`\t${bindingName}: FileStorageBinding;`);
		}
	}

	// Add timer bindings
	if (config.timer) {
		for (const bindingName of Object.keys(config.timer)) {
			properties.push(`\t${bindingName}: TimerBinding;`);
		}
	}

	// Add auth binding
	if (config.auth) {
		properties.push(`\tPLOY_AUTH: PloyAuth;`);
	}

	// Build the output
	const lines: string[] = [
		"// This file is auto-generated by `ploy types`. Do not edit manually.",
		"",
	];

	// Module augmentation for @meetploy/nextjs (Next.js projects using getPloyContext)
	lines.push('declare module "@meetploy/nextjs" {');
	lines.push("\tinterface PloyEnv {");
	for (const prop of properties) {
		lines.push(`\t${prop}`);
	}
	lines.push("\t}");
	lines.push("}");
	lines.push("");

	// Global types from @meetploy/types
	const p = "@meetploy/types";
	lines.push("declare global {");
	lines.push(
		`\ttype PloyHandler<TEnv = unknown> = import("${p}").PloyHandler<TEnv>;`,
	);
	lines.push(`\ttype Ploy = PloyHandler<PloyEnv>;`);
	lines.push("");
	// Web platform type declarations (Request, Response, URL, Headers, etc.)
	lines.push(WEB_PLATFORM_TYPES);
	lines.push("");
	lines.push(`\t// Binding types`);
	lines.push(`\ttype D1Database = import("${p}").D1Database;`);
	lines.push(
		`\ttype D1PreparedStatement = import("${p}").D1PreparedStatement;`,
	);
	lines.push(`\ttype D1Result<T = unknown> = import("${p}").D1Result<T>;`);
	lines.push(`\ttype D1ResultMeta = import("${p}").D1ResultMeta;`);
	lines.push(`\ttype CacheBinding = import("${p}").CacheBinding;`);
	lines.push(`\ttype QueueBinding = import("${p}").QueueBinding;`);
	lines.push(`\ttype StateBinding = import("${p}").StateBinding;`);
	lines.push(`\ttype WorkflowBinding = import("${p}").WorkflowBinding;`);
	lines.push(`\ttype FileStorageBinding = import("${p}").FileStorageBinding;`);
	lines.push(`\ttype TimerBinding = import("${p}").TimerBinding;`);
	lines.push(`\ttype PloyAuth = import("${p}").PloyAuth;`);
	lines.push(`\ttype PloyUser = import("${p}").PloyUser;`);
	lines.push("");
	lines.push(`\t// Handler and context types`);
	lines.push(
		`\ttype WorkflowContext<TEnv = unknown, TInput = unknown> = import("${p}").WorkflowContext<TEnv, TInput>;`,
	);
	lines.push(`\ttype QueueMessageEvent = import("${p}").QueueMessageEvent;`);
	lines.push(`\ttype ScheduledEvent = import("${p}").ScheduledEvent;`);
	lines.push(`\ttype TimerEvent = import("${p}").TimerEvent;`);
	lines.push(`\ttype ExecutionContext = import("${p}").ExecutionContext;`);
	lines.push("");
	lines.push("\tinterface PloyEnv {");
	for (const prop of properties) {
		lines.push(`\t${prop}`);
	}
	lines.push("\t}");
	lines.push("}");
	lines.push("");

	// Export to make this file a module (required for declare global to work)
	lines.push("export {};");
	lines.push("");

	return lines.join("\n");
}

function getOutputPath(options: TypesCommandOptions): string {
	if (options.output) {
		return options.output;
	}
	return "env.d.ts";
}

export async function typesCommand(options: TypesCommandOptions = {}) {
	const cwd = process.cwd();

	// Read ploy.yaml from current directory
	const config = await readPloyConfig(cwd);

	if (!config) {
		console.error("Error: ploy.yaml not found in current directory");
		process.exit(1);
	}

	// Check if there are any bindings to generate
	const hasBindings =
		config.env ||
		config.ai ||
		config.db ||
		config.queue ||
		config.cache ||
		config.state ||
		config.workflow ||
		config.fs ||
		config.timer ||
		config.cron ||
		config.auth;

	if (!hasBindings) {
		console.log("No bindings found in ploy.yaml. Generating empty Env.");
	}

	// Generate the type file content
	const content = generateEnvType(config);

	// Determine output path
	const outputPath = getOutputPath(options);
	const fullOutputPath = join(cwd, outputPath);

	// Ensure output directory exists
	const outputDir = dirname(fullOutputPath);
	await mkdir(outputDir, { recursive: true });

	// Write the file
	await writeFile(fullOutputPath, content, "utf-8");

	console.log(`Generated ${outputPath}`);

	// Update tsconfig.json to include the generated file
	const updated = await updateTsConfigInclude(cwd, outputPath);
	if (updated) {
		console.log(`Updated tsconfig.json to include ${outputPath}`);
	}

	process.exit(0);
}

export function parseTypesArgs(args: string[]): TypesCommandOptions {
	const options: TypesCommandOptions = {};

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		if (arg === "-o" || arg === "--output") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error(`Error: ${arg} requires a path argument`);
				process.exit(1);
			}
			options.output = nextArg;
			i++;
		} else if (arg === "-h" || arg === "--help") {
			printTypesHelp();
			process.exit(0);
		}
	}

	return options;
}

export function printTypesHelp() {
	console.log("Usage: ploy types [options]");
	console.log("");
	console.log("Generate TypeScript types from ploy.yaml bindings");
	console.log("");
	console.log("Options:");
	console.log("  -o, --output <path>  Output file path (default: env.d.ts)");
	console.log("  -h, --help           Show this help message");
	console.log("");
	console.log("Examples:");
	console.log(
		"  ploy types                    Generate env.d.ts in current directory",
	);
	console.log("  ploy types -o env.d.ts    Generate types to specific path");
}
