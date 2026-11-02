import { createHash } from "node:crypto";

/** Internal Linux Root filesystem primitive only. No server, authorization permit, command or effect dispatcher. */
export const EXECUTION_GUEST_JOURNAL_SOURCE = String.raw`
import fs from "node:fs";
import { createHash } from "node:crypto";
const BASE = "/run/ploy/execution-controller";
const ROOT = BASE + "/guest-journal";
const HELPER = BASE + "/controller.mjs";
const CONTROLLER = [
	"organizationId",
	"projectId",
	"allocationId",
	"attemptId",
	"epoch",
	"bootId",
	"physicalId",
	"scopeHash",
	"recipeSha256",
	"absoluteDeadline",
	"rootBootId",
	"controllerInstanceId",
	"pid",
	"processStart",
];
const DESCRIPTOR = [
	"action",
	"index",
	"requestHash",
	"executionAssertionHash",
	"assertionNonceHash",
	"idempotencyHash",
	"expectedStageReceiptId",
];
const ACTIONS = new Set([
	"bootstrap-pinned",
	"transfer-chunk",
	"restore",
	"install-current-auth",
	"start-restored",
]);
const HASH = /^[a-f0-9]{64}$/;
let processFence;
function fail() {
	throw Error("EXECUTION_GUEST_UNKNOWN");
}
function exact(v, keys) {
	if (
		!v ||
		typeof v !== "object" ||
		Array.isArray(v) ||
		Object.getPrototypeOf(v) !== Object.prototype ||
		Object.keys(v).length !== keys.length ||
		keys.some(
			(k) =>
				!Object.hasOwn(v, k) ||
				!Object.hasOwn(Object.getOwnPropertyDescriptor(v, k), "value"),
		)
	)
		fail();
}
function same(a, b) {
	return JSON.stringify(a) === JSON.stringify(b);
}
function protectedPath(path) {
	let p = "";
	for (const part of ["/", ...path.split("/").filter(Boolean)]) {
		p = part === "/" ? "/" : p === "/" ? "/" + part : p + "/" + part;
		const s = fs.lstatSync(p);
		if (s.isSymbolicLink() || s.uid !== 0 || (s.mode & 0o022) !== 0) fail();
	}
}
function syncDir(path) {
	const fd = fs.openSync(
		path,
		fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
	);
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}
function directory(path, parent, create = true) {
	let created = false;
	if (create) {
		try {
			fs.mkdirSync(path, { mode: 0o500 });
			created = true;
			syncDir(parent);
		} catch (e) {
			if (e.code !== "EEXIST") throw e;
		}
	}
	protectedPath(path);
	const s = fs.lstatSync(path);
	if (!s.isDirectory() || (s.mode & 0o077) !== 0) fail();
	return created;
}
function writeNew(path, value, parent) {
    try { writeFresh(path, value, parent); } catch (error) {
        if (processFence) processFence.invalid = true;
        throw error;
    }
}
function writeFresh(path, value, parent) {
    protectedPath(parent);
    const directory = fs.lstatSync(parent);
    if (!directory.isDirectory() || (directory.mode & 0o077) !== 0) fail();
	const content = JSON.stringify(value);
	if (Buffer.byteLength(content) > 32768) fail();
	const fd = fs.openSync(
		path,
		fs.constants.O_WRONLY |
			fs.constants.O_CREAT |
			fs.constants.O_EXCL |
			fs.constants.O_NOFOLLOW,
		0o400,
	);
	try {
		fs.fchownSync(fd, 0, 0);
		fs.writeFileSync(fd, content);
		fs.fchmodSync(fd, 0o400);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	syncDir(parent);
}
function readPrivate(path) {
	protectedPath(path);
	const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	try {
		const s = fs.fstatSync(fd);
		if (
			!s.isFile() ||
			s.nlink !== 1 ||
			s.uid !== 0 ||
			s.gid !== 0 ||
			(s.mode & 0o777) !== 0o400 ||
			s.size > 32768
		)
			fail();
		const text = fs.readFileSync(fd, "utf8"),
			value = JSON.parse(text);
		if (JSON.stringify(value) !== text) fail();
		return value;
	} finally {
		fs.closeSync(fd);
	}
}
function optional(path) {
	try {
		return readPrivate(path);
	} catch (e) {
		if (e.code === "ENOENT") return undefined;
		throw e;
	}
}
function descriptor(raw) {
	exact(raw, DESCRIPTOR);
	if (
		!ACTIONS.has(raw.action) ||
		typeof raw.requestHash !== "string" ||
		!HASH.test(raw.requestHash) ||
		typeof raw.executionAssertionHash !== "string" ||
		!HASH.test(raw.executionAssertionHash) ||
		typeof raw.assertionNonceHash !== "string" ||
		!HASH.test(raw.assertionNonceHash) ||
		typeof raw.idempotencyHash !== "string" ||
		!HASH.test(raw.idempotencyHash) ||
		typeof raw.expectedStageReceiptId !== "string" ||
		!/^[A-Za-z0-9_.:-]{1,200}$/.test(raw.expectedStageReceiptId)
	)
		fail();
	if (raw.action === "transfer-chunk") {
		if (!Number.isSafeInteger(raw.index) || raw.index < 0 || raw.index > 255)
			fail();
	} else if (raw.index !== null) fail();
	return Object.fromEntries(DESCRIPTOR.map((k) => [k, raw[k]]));
}
function slotFor(raw) {
	exact(raw, ["action", "index"]);
	if (!ACTIONS.has(raw.action)) fail();
	if (raw.action === "transfer-chunk") {
		if (!Number.isSafeInteger(raw.index) || raw.index < 0 || raw.index > 255)
			fail();
		return "transfer-" + String(raw.index).padStart(3, "0");
	}
	if (raw.index !== null) fail();
	return raw.action;
}
function processStart(pid) {
	const status = fs.readFileSync("/proc/" + pid + "/status", "utf8");
	if (!/^Uid:\s+0\s+0\s+0\s+0\s*$/m.test(status) || /^State:\s+Z/m.test(status))
		fail();
	const args = fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\0");
	if (args[1] !== HELPER || args[2] !== "serve" || args[3] !== "") fail();
	const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
	return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
}
function controller(raw) {
	exact(raw, CONTROLLER);
	for (const k of [
		"organizationId",
		"projectId",
		"allocationId",
		"attemptId",
		"bootId",
		"physicalId",
		"rootBootId",
		"controllerInstanceId",
	])
		if (typeof raw[k] !== "string" || !/^[A-Za-z0-9_.:-]{1,200}$/.test(raw[k]))
			fail();
	if (
		!raw.physicalId.startsWith("_ploy:private-execution:v2:") ||
		!Number.isSafeInteger(raw.epoch) ||
		raw.epoch < 1 ||
		typeof raw.scopeHash !== 'string' || !HASH.test(raw.scopeHash) ||
        typeof raw.recipeSha256 !== 'string' || !HASH.test(raw.recipeSha256) ||
		!Number.isSafeInteger(raw.absoluteDeadline) ||
		!Number.isSafeInteger(raw.pid) ||
		raw.pid < 1 ||
		typeof raw.processStart !== "string" ||
		!/^\d{1,64}$/.test(raw.processStart)
	)
		fail();
	return Object.fromEntries(CONTROLLER.map((k) => [k, raw[k]]));
}
export class RootGuestJournal {
	#context;
	#end;
	#initialized = false;
	#handles = new WeakMap();
	#closed = false;
	constructor(raw) {
		try {
			exact(raw, ["controller", "applicationRuntimeSha256", "bootstrapSha256"]);
			if (
				typeof raw.applicationRuntimeSha256 !== 'string' || !HASH.test(raw.applicationRuntimeSha256) ||
                typeof raw.bootstrapSha256 !== 'string' || !HASH.test(raw.bootstrapSha256)
			)
				fail();
			this.#context = {
				controller: controller(raw.controller),
				applicationRuntimeSha256: raw.applicationRuntimeSha256,
				bootstrapSha256: raw.bootstrapSha256,
			};
			const remaining = this.#context.controller.absoluteDeadline - Date.now();
			if (
				!Number.isSafeInteger(remaining) ||
				remaining <= 0 ||
				remaining > 86400000
			)
				fail();
			const monotonic = performance.now();
			this.#end = processFence?.end ?? monotonic + remaining;
			this.#current();
			if (!processFence)
				processFence = {
					controller: this.#context.controller,
					end: this.#end,
					lastWall: Date.now(),
					lastMono: monotonic,
					invalid: false,
				};
			const created = directory(ROOT, BASE);
			directory(ROOT + "/slots", ROOT, created);
			directory(ROOT + "/nonces", ROOT, created);
			const old = optional(ROOT + "/context.json");
			if (created) {
				if (old !== undefined) fail();
				writeNew(ROOT + "/context.json", this.#context, ROOT);
			} else if (old === undefined || !same(old, this.#context)) fail();
			this.#initialized = true;
			this.#current();
		} catch (error) {
			this.#closed = true;
			if (processFence) processFence.invalid = true;
			throw Error("EXECUTION_GUEST_UNKNOWN", { cause: error });
		}
	}
	#current() {
		try {
			this.#checkCurrent();
		} catch (error) {
			this.#closed = true;
			this.#handles = new WeakMap();
			if (processFence) processFence.invalid = true;
			throw error;
		}
	}
	#checkCurrent() {
		const wall = Date.now(),
			monotonic = performance.now();
		if (!Number.isSafeInteger(wall) || !Number.isFinite(monotonic)) fail();
		if (processFence) {
			if (
				processFence.invalid ||
				!same(processFence.controller, this.#context.controller) ||
				!Number.isFinite(wall) ||
				!Number.isFinite(monotonic) ||
				wall < processFence.lastWall ||
				monotonic < processFence.lastMono
			) {
				processFence.invalid = true;
				fail();
			}
			processFence.lastWall = wall;
			processFence.lastMono = monotonic;
		}
		if (
			process.platform !== "linux" ||
			process.getuid() !== 0 ||
			this.#closed ||
			wall >= this.#context.controller.absoluteDeadline ||
			monotonic >= this.#end
		)
			fail();
		const actual = controller(readPrivate(BASE + "/state.json"));
		if (
			!same(actual, this.#context.controller) ||
			actual.pid !== process.pid ||
			processStart(actual.pid) !== actual.processStart
		)
			fail();
		protectedPath(HELPER);
		const fd = fs.openSync(
			HELPER,
			fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
		);
		try {
			const s = fs.fstatSync(fd);
			if (
				!s.isFile() ||
				s.nlink !== 1 ||
				s.uid !== 0 ||
				(s.mode & 0o077) !== 0 ||
				s.size > 1048576 ||
				createHash("sha256").update(fs.readFileSync(fd)).digest("hex") !==
					actual.recipeSha256
			)
				fail();
		} finally {
			fs.closeSync(fd);
		}
		if (
			this.#initialized &&
			!same(readPrivate(ROOT + "/context.json"), this.#context)
		)
			fail();
	}
	#quarantine(error) {
        this.#closed = true;
        this.#handles = new WeakMap();
        if (processFence) processFence.invalid = true;
        throw error;
    }
    #nonceKeys() {
        try {
            protectedPath(ROOT + '/nonces');
            const directory = fs.lstatSync(ROOT + '/nonces');
            if (!directory.isDirectory() || (directory.mode & 0o077) !== 0) fail();
            return fs.readdirSync(ROOT + '/nonces');
        } catch(error) { this.#quarantine(error); }
    }
    #barrier(key) {
        try {
            if (typeof key !== 'string' || !HASH.test(key)) fail();
            const prior = readPrivate(ROOT + '/nonces/' + key);
            exact(prior, ['slot','context','descriptor']);
            const previous = descriptor(prior.descriptor);
            if (!same(prior.context, this.#context) || key !== previous.assertionNonceHash || prior.slot !== slotFor({action:previous.action,index:previous.index})) fail();
            return {prior, previous};
        } catch(error) { this.#quarantine(error); }
    }
    #record(slot) {
        try {
		const intent = optional(ROOT + "/slots/" + slot + ".intent");
		if (intent === undefined) {
			if (
				optional(ROOT + "/slots/" + slot + ".dispatched") !== undefined ||
				optional(ROOT + "/slots/" + slot + ".committed") !== undefined
			)
				fail();
			return undefined;
		}
		exact(intent, ["context", "descriptor"]);
		if (!same(intent.context, this.#context)) fail();
		const d = descriptor(intent.descriptor);
		if (slotFor({ action: d.action, index: d.index }) !== slot) fail();
		const record = {context:this.#context,descriptor:d};
        const {prior} = this.#barrier(d.assertionNonceHash);
        if (!same(prior,{slot,...record})) fail();
        return record;
        } catch(error) { this.#quarantine(error); }
	}
	reserve(raw) {
		try {
			this.#current();
			const d = descriptor(raw),
				slot = slotFor({ action: d.action, index: d.index });
			if (this.#record(slot) !== undefined) fail();
			const nonces = this.#nonceKeys();
			if (nonces.length >= 512) fail();
			for (const key of nonces) {
				const {prior, previous} = this.#barrier(key);
				if (
					key === d.assertionNonceHash ||
					previous.idempotencyHash === d.idempotencyHash ||
					prior.slot === slot
				)
					fail();
			}
			this.#current();
			const record = { context: this.#context, descriptor: d };
			writeNew(
				ROOT + "/nonces/" + d.assertionNonceHash,
				{ slot, ...record },
				ROOT + "/nonces",
			);
			writeNew(ROOT + "/slots/" + slot + ".intent", record, ROOT + "/slots");
			this.#current();
			const handle = Object.freeze({});
			this.#handles.set(handle, { slot, record, phase: "intent" });
			return handle;
		} catch {
			fail();
		}
	}
	markDispatched(handle) {
        this.#current();
        const value = this.#handles.get(handle);
        if (!value || value.phase !== 'intent') fail();
		try {
            if (!same(this.#record(value.slot), value.record)) fail();
			writeNew(
				ROOT + "/slots/" + value.slot + ".dispatched",
				value.record,
				ROOT + "/slots",
			);
			value.phase = "dispatched";
			this.#current();
		} catch (error) {
			this.#quarantine(error);
		}
	}
	commit(handle, receiptHash) {
        this.#current();
        if (typeof receiptHash !== 'string' || !HASH.test(receiptHash)) fail();
        const value = this.#handles.get(handle);
        if (!value || value.phase !== 'dispatched') fail();
		try {
			if (
				!same(this.#record(value.slot), value.record) ||
				!same(
					readPrivate(ROOT + "/slots/" + value.slot + ".dispatched"),
					value.record,
				)
			)
				fail();
			writeNew(
				ROOT + "/slots/" + value.slot + ".committed",
				{ ...value.record, receiptHash },
				ROOT + "/slots",
			);
			value.phase = "committed";
			this.#handles.delete(handle);
			this.#current();
		} catch (error) {
			this.#quarantine(error);
		}
	}
	read(raw) {
        const slot = slotFor(raw);
		try {
			this.#current();
			const record = this.#record(slot);
			if (record === undefined) return { state: "absent" };
			const dispatched = optional(ROOT + "/slots/" + slot + ".dispatched"),
				committed = optional(ROOT + "/slots/" + slot + ".committed");
			if (dispatched !== undefined && !same(dispatched, record)) fail();
			if (committed !== undefined) {
				exact(committed, ["context", "descriptor", "receiptHash"]);
				if (
					dispatched === undefined ||
                    typeof committed.receiptHash !== 'string' || !HASH.test(committed.receiptHash) ||
					!same(committed, { ...record, receiptHash: committed.receiptHash })
				)
					fail();
				return {
					state: "committed",
					requestHash: record.descriptor.requestHash,
					receiptHash: committed.receiptHash,
				};
			}
			return {
				state: dispatched === undefined ? "intent" : "dispatched",
				requestHash: record.descriptor.requestHash,
			};
		} catch (error) {
			this.#quarantine(error);
		}
	}
	close() {
		this.#closed = true;
		this.#handles = new WeakMap();
	}
}
`;
export const EXECUTION_GUEST_JOURNAL_SHA256 = createHash("sha256")
	.update(EXECUTION_GUEST_JOURNAL_SOURCE)
	.digest("hex");
