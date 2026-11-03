import { createHash } from "node:crypto";

import { EXECUTION_GUEST_JOURNAL_SHA256 } from "./execution-guest-journal.js";

/** Fixed Linux Root launch primitive. An authenticated controller must separately authorize every effect. */
export const EXECUTION_GUEST_BOOTSTRAP_SOURCE =
	String.raw`import fs from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { RootGuestJournal } from "./guest-journal.mjs";
const BASE = "/run/ploy/execution-controller";
const PRIVATE = BASE + "/guest-private";
const CONFIG = PRIVATE + "/control-only.json";
const PID = PRIVATE + "/runtime-pid.json";
const APPLICATION = "/opt/ploy/application";
const PAUSED = APPLICATION + "/paused.mjs";
const NORMAL = APPLICATION + "/runtime.mjs";
const HOME = "/home/ploy-agent";
const SELF = BASE + "/guest-bootstrap.mjs";
const JOURNAL = BASE + "/guest-journal.mjs";
const JOURNAL_SHA =
	"__JOURNAL_SHA__";
const HASH = /^[a-f0-9]{64}$/;
const ACTOR = [
	"tenantId",
	"taskId",
	"attemptId",
	"epoch",
	"bootId",
	"conversationId",
	"savedSessionIdHash",
	"executionExpiresAt",
];
const ENV = Object.freeze({
	PATH: "/usr/local/bin:/usr/bin:/bin",
	HOME,
	LANG: "C.UTF-8",
});
function fail() {
	throw Error("EXECUTION_GUEST_BOOTSTRAP_UNKNOWN");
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
function digest(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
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
function makeDirectory(path, mode, parent, fresh = false) {
	protectedPath(parent);
	try {
		fs.mkdirSync(path, { mode });
		syncDir(parent);
	} catch (e) {
		if (fresh || e.code !== "EEXIST") throw e;
	}
	protectedPath(path);
	if (!fs.lstatSync(path).isDirectory()) fail();
}
function writeFresh(path, bytes, mode, parent) {
	protectedPath(parent);
	const fd = fs.openSync(
		path,
		fs.constants.O_WRONLY |
			fs.constants.O_CREAT |
			fs.constants.O_EXCL |
			fs.constants.O_NOFOLLOW,
		mode,
	);
	try {
		fs.fchownSync(fd, 0, 0);
		fs.writeFileSync(fd, bytes);
		fs.fchmodSync(fd, mode);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	syncDir(parent);
}
function pinned(path, expected, max) {
	protectedPath(path);
	const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	try {
		const s = fs.fstatSync(fd);
		if (
			!s.isFile() ||
			s.uid !== 0 ||
			s.nlink !== 1 ||
			(s.mode & 0o222) !== 0 ||
			s.size > max ||
			digest(fs.readFileSync(fd)) !== expected
		)
			fail();
		return { inode: String(s.ino), device: String(s.dev) };
	} finally {
		fs.closeSync(fd);
	}
}
function identity(pid) {
	const text = fs.readFileSync("/proc/" + pid + "/status", "utf8");
	if (/^State:\s+Z/m.test(text)) fail();
	const value = (name) => {
		const m = text.match(new RegExp("^" + name + ":[\\t ]*(.*)$", "m"));
		if (!m) fail();
		return m[1].trim();
	};
	return {
		start: (() => {
			const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
			return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
		})(),
		uids: value("Uid").split(/\s+/).map(Number),
		gids: value("Gid").split(/\s+/).map(Number),
		groups: value("Groups") ? value("Groups").split(/\s+/).map(Number) : [],
		nnp: value("NoNewPrivs"),
		caps: ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"].map(value),
		args: fs
			.readFileSync("/proc/" + pid + "/cmdline", "utf8")
			.split("\0")
			.filter(Boolean),
		env: fs
			.readFileSync("/proc/" + pid + "/environ", "utf8")
			.split("\0")
			.filter(Boolean)
			.sort(),
	};
}
function actors() {
	const found = [];
	for (const id of fs.readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
		try {
			const text = fs.readFileSync("/proc/" + id + "/status", "utf8");
			if (/^State:\s+Z/m.test(text)) continue;
			const match = text.match(/^Uid:\s+(.+)$/m);
			if (match && match[1].trim().split(/\s+/).map(Number).some((uid) => uid === 10001 || uid === 10002))
				found.push(Number(id));
		} catch (e) {
			if (e.code !== "ENOENT" && e.code !== "ESRCH") throw e;
		}
	}
	return found.sort((a, b) => a - b);
}
function readPidRecord() {
	protectedPath(PID);
	const fd = fs.openSync(PID, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	try {
		const stat = fs.fstatSync(fd);
		if (
			!stat.isFile() ||
			stat.uid !== 0 ||
			stat.gid !== 0 ||
			stat.nlink !== 1 ||
			(stat.mode & 0o777) !== 0o400 ||
			stat.size > 32768
		)
			fail();
		return JSON.parse(fs.readFileSync(fd, "utf8"));
	} finally {
		fs.closeSync(fd);
	}
}
function configOpen(pid, expected) {
	for (const id of fs.readdirSync("/proc/" + pid + "/fd")) {
		try {
			const value = fs.statSync("/proc/" + pid + "/fd/" + id);
			if (value.dev === expected.dev && value.ino === expected.ino) return true;
		} catch (e) {
			if (e.code !== "ENOENT" && e.code !== "ESRCH") throw e;
		}
	}
	return false;
}
function parseConfig(bytes, expected) {
	if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > 65536)
		fail();
	const cfg = JSON.parse(
		new TextDecoder("utf8", { fatal: true }).decode(bytes),
	);
	exact(cfg, ["version", "authorityClass", "apiOrigin", "token", "binding"]);
	if (
		cfg.version !== 1 ||
		cfg.authorityClass !== "root-control-only-config" ||
		cfg.apiOrigin !== expected.apiOrigin ||
		typeof cfg.token !== "string" ||
		cfg.token.length < 1 ||
		cfg.token.length > 16384
	)
		fail();
	const url = new URL(cfg.apiOrigin);
	if (
		url.protocol !== "https:" ||
		url.origin !== cfg.apiOrigin ||
		url.username ||
		url.password
	)
		fail();
	exact(cfg.binding, [...ACTOR, "applicationRuntimeSha256", "trust"]);
	for (const key of ACTOR) if (cfg.binding[key] !== expected.actor[key]) fail();
	if (
		cfg.binding.applicationRuntimeSha256 !==
		expected.journal.applicationRuntimeSha256
	)
		fail();
	return { configSha256: digest(bytes) };
}
export class RootGuestBootstrap {
	#expected;
	#journal;
	#handles = new WeakMap();
	#invalid = false;
	constructor(encoded) {
		if (typeof encoded !== "string" || Buffer.byteLength(encoded) > 32768)
			fail();
		const e = JSON.parse(encoded);
		exact(e, ["journal", "actor", "apiOrigin"]);
		exact(e.actor, ACTOR);
		for (const k of [
			"tenantId",
			"taskId",
			"attemptId",
			"bootId",
			"conversationId",
		])
			if (
				typeof e.actor[k] !== "string" ||
				!/^[A-Za-z0-9_.:-]{1,200}$/.test(e.actor[k])
			)
				fail();
		if (
			typeof e.actor.savedSessionIdHash !== "string" ||
			!HASH.test(e.actor.savedSessionIdHash) ||
			!Number.isSafeInteger(e.actor.epoch) ||
			e.actor.epoch < 1 ||
			!Number.isSafeInteger(e.actor.executionExpiresAt)
		)
			fail();
		if (typeof e.apiOrigin !== "string") fail();
		const url = new URL(e.apiOrigin);
		if (
			url.protocol !== "https:" ||
			url.origin !== e.apiOrigin ||
			url.username ||
			url.password
		)
			fail();
		if (
			e.actor.attemptId !== e.journal.controller.attemptId ||
			e.actor.epoch !== e.journal.controller.epoch ||
			e.actor.bootId !== e.journal.controller.bootId ||
			e.actor.executionExpiresAt !== e.journal.controller.absoluteDeadline
		)
			fail();
		this.#expected = e;
		this.#journal = new RootGuestJournal(e.journal);
		this.#current();
	}
	#current() {
		if (this.#invalid) fail();
		this.#journal.read({ action: "bootstrap-pinned", index: null });
		if (fileURLToPath(import.meta.url) !== SELF) fail();
		pinned(SELF, this.#expected.journal.bootstrapSha256, 1048576);
		pinned(JOURNAL, JOURNAL_SHA, 1048576);
	}
	reserveBootstrap(descriptorJson, runtime, rawConfig) {
		let intent, runtimeCopy, configCopy;
		try {
			this.#current();
			if (
				typeof descriptorJson !== "string" ||
				Buffer.byteLength(descriptorJson) > 8192 ||
				!Buffer.isBuffer(runtime) ||
				runtime.length < 1 ||
				runtime.length > 16777216 ||
				!Buffer.isBuffer(rawConfig) ||
				rawConfig.length < 1 ||
				rawConfig.length > 65536
			) fail();
			runtimeCopy = Buffer.from(runtime);
			configCopy = Buffer.from(rawConfig);
			if (digest(runtimeCopy) !== this.#expected.journal.applicationRuntimeSha256) fail();
			const descriptor = JSON.parse(descriptorJson);
			if (descriptor.action !== "bootstrap-pinned" || descriptor.index !== null || actors().length !== 0) fail();
			const { configSha256 } = parseConfig(configCopy, this.#expected);
			intent = this.#journal.reserve(descriptor);
			const handle = Object.freeze({});
			this.#handles.set(handle, {
				intent, configSha256, runtime: runtimeCopy, config: configCopy,
				phase: "reserved", child: undefined, pid: undefined, start: undefined,
			});
			return handle;
		} catch {
			runtimeCopy?.fill(0);
			configCopy?.fill(0);
			if (intent) this.#invalid = true;
			fail();
		}
	}
	dispatchReserved(handle) {
		const state = this.#handles.get(handle);
		if (!state || state.phase !== "reserved") fail();
		state.phase = "dispatching";
		try {
			this.#current();
			if (actors().length !== 0 || digest(state.runtime) !== this.#expected.journal.applicationRuntimeSha256 || parseConfig(state.config, this.#expected).configSha256 !== state.configSha256) fail();
			this.#journal.markDispatched(state.intent);
			makeDirectory("/opt/ploy", 0o755, "/opt");
			makeDirectory(APPLICATION, 0o755, "/opt/ploy", true);
			makeDirectory(PRIVATE, 0o500, BASE, true);
			makeDirectory(HOME, 0o755, "/home", true);
			writeFresh(PAUSED, state.runtime, 0o444, APPLICATION);
			writeFresh(NORMAL, state.runtime, 0o444, APPLICATION);
			writeFresh(CONFIG, state.config, 0o600, PRIVATE);
			const a = pinned(PAUSED, this.#expected.journal.applicationRuntimeSha256, 16777216),
				b = pinned(NORMAL, this.#expected.journal.applicationRuntimeSha256, 16777216);
			if (a.inode === b.inode && a.device === b.device) fail();
			this.#current();
			state.phase = "prepared";
			return handle;
		} catch {
			state.phase = "failed";
			this.#invalid = true;
			fail();
		} finally {
			state.runtime?.fill(0);
			state.config?.fill(0);
			state.runtime = undefined;
			state.config = undefined;
		}
	}
	cancelReserved(handle) {
		const state = this.#handles.get(handle);
		if (!state || state.phase !== "reserved") fail();
		state.phase = "cancelled";
		state.runtime?.fill(0);
		state.config?.fill(0);
		state.runtime = undefined;
		state.config = undefined;
	}
	prepare(descriptorJson, runtime, rawConfig) {
		return this.dispatchReserved(this.reserveBootstrap(descriptorJson, runtime, rawConfig));
	}
	async spawnPaused(handle) {
		const state = this.#handles.get(handle);
		if (!state || state.phase !== "prepared") fail();
		let fd;
		try {
			this.#current();
			if (actors().length !== 0) fail();
			pinned(PAUSED, this.#expected.journal.applicationRuntimeSha256, 16777216);
			protectedPath(CONFIG);
			fd = fs.openSync(CONFIG, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
			const st = fs.fstatSync(fd);
			if (
				!st.isFile() ||
				st.nlink !== 1 ||
				st.uid !== 0 ||
				(st.mode & 0o777) !== 0o600
			)
				fail();
			protectedPath("/usr/bin/setpriv");
			protectedPath(process.execPath);
			const child = spawn(
				"/usr/bin/setpriv",
				[
					"--reuid=10001",
					"--regid=10001",
					"--clear-groups",
					"--no-new-privs",
					"--inh-caps=-all",
					"--ambient-caps=-all",
					"--bounding-set=-all",
					process.execPath,
					"--no-addons",
					"--use-openssl-ca",
					PAUSED,
				],
				{
					env: ENV,
					cwd: HOME,
					stdio: ["ignore", "ignore", "ignore", fd, "pipe"],
				},
			);
			state.child = child;
			state.phase = "spawned";
			child.once("error", () => {
				state.phase = "failed";
				this.#invalid = true;
			});
			child.once("exit", () => {
				if (state.phase !== "stopping" && state.phase !== "stopped") {
					state.phase = "failed";
					this.#invalid = true;
				}
			});
			if (!child.pid) fail();
			state.pid = child.pid;
			const end = performance.now() + 2000;
			for (;;) {
				this.#current();
				if (state.phase === "failed" || performance.now() >= end) fail();
				try {
					const actual = identity(state.pid);
					if (
						actual.uids.every((x) => x === 10001) &&
						actual.gids.every((x) => x === 10001) &&
						actual.nnp === "1" &&
						actual.caps.every((x) => /^0+$/.test(x)) &&
						actual.groups.every((x) => x === 10001) &&
						same(actual.args, [
							process.execPath,
							"--no-addons",
							"--use-openssl-ca",
							PAUSED,
						])
					) {
						state.start = actual.start;
						break;
					}
				} catch (e) {
					if (
						e.code !== "ENOENT" &&
						e.code !== "ESRCH" &&
						e.message !== "EXECUTION_GUEST_BOOTSTRAP_UNKNOWN"
					)
						throw e;
				}
				await new Promise((r) => setTimeout(r, 5));
			}
			writeFresh(
				PID,
				JSON.stringify({
					controller: this.#expected.journal.controller,
					pid: state.pid,
					processStart: state.start,
					applicationRuntimeSha256:
						this.#expected.journal.applicationRuntimeSha256,
					bootstrapSha256: this.#expected.journal.bootstrapSha256,
					configSha256: state.configSha256,
					entry: PAUSED,
					mode: "control-only",
				}),
				0o400,
				PRIVATE,
			);
			for (;;) {
				this.#current();
				if (state.phase === "failed" || performance.now() >= end) fail();
				if (!configOpen(state.pid, st)) break;
				await new Promise((r) => setTimeout(r, 5));
			}
			state.phase = "awaiting-start";
			return this.observe(handle);
		} catch (error) {
			this.#invalid = true;
			await this.stop(handle).catch(() => {});
			throw Error("EXECUTION_GUEST_BOOTSTRAP_UNKNOWN", { cause: error });
		} finally {
			if (fd !== undefined) fs.closeSync(fd);
		}
	}
	observe(handle) {
		try {
			this.#current();
			const s = this.#handles.get(handle);
			if (
				!s ||
				!["awaiting-start", "started"].includes(s.phase) ||
				!s.pid ||
				!s.start
			)
				fail();
			const actual = identity(s.pid);
			if (
				actual.start !== s.start ||
				!actual.uids.every((x) => x === 10001) ||
				!actual.gids.every((x) => x === 10001) ||
				actual.groups.some((x) => x !== 10001) ||
				actual.nnp !== "1" ||
				actual.caps.some((x) => !/^0+$/.test(x)) ||
				!same(actual.args, [
					process.execPath,
					"--no-addons",
					"--use-openssl-ca",
					PAUSED,
				]) ||
				!same(
					actual.env,
					Object.entries(ENV)
						.map(([k, v]) => k + "=" + v)
						.sort(),
				) ||
				!same(actors(), [s.pid])
			)
				fail();
			const record = readPidRecord();
			if (
				!same(record, {
					controller: this.#expected.journal.controller,
					pid: s.pid,
					processStart: s.start,
					applicationRuntimeSha256:
						this.#expected.journal.applicationRuntimeSha256,
					bootstrapSha256: this.#expected.journal.bootstrapSha256,
					configSha256: s.configSha256,
					entry: PAUSED,
					mode: "control-only",
				})
			)
				fail();
			pinned(PAUSED, this.#expected.journal.applicationRuntimeSha256, 16777216);
			pinned(NORMAL, this.#expected.journal.applicationRuntimeSha256, 16777216);
			return {
				phase: s.phase,
				pid: s.pid,
				processStart: s.start,
				uid: 10001,
				gid: 10001,
				entry: PAUSED,
				applicationRuntimeSha256:
					this.#expected.journal.applicationRuntimeSha256,
				bootstrapSha256: this.#expected.journal.bootstrapSha256,
				configSha256: s.configSha256,
				actorCount: 1,
				noNewPrivs: true,
				allCapabilitiesZero: true,
			};
		} catch {
			this.#invalid = true;
			fail();
		}
	}
	async releaseStart(handle, frame) {
		try {
			const facts = this.observe(handle),
				s = this.#handles.get(handle);
			if (s.phase !== "awaiting-start" || !Buffer.isBuffer(frame)) fail();
			const expected = Buffer.from(
				'{"applicationRuntimeSha256":"' +
					facts.applicationRuntimeSha256 +
					'","authorityClass":"root-control-only-start","configSha256":"' +
					facts.configSha256 +
					'","version":1}\n',
			);
			if (!frame.equals(expected)) fail();
			s.phase = "started";
			await new Promise((resolve, reject) =>
				s.child.stdio[4].write(frame, (e) => (e ? reject(e) : resolve())),
			);
			this.observe(handle);
		} catch {
			this.#invalid = true;
			fail();
		}
	}
	parentChannel(handle) {
		this.observe(handle);
		const s = this.#handles.get(handle);
		if (s.phase !== "started") fail();
		return s.child.stdio[4];
	}
	async stop(handle) {
		const s = this.#handles.get(handle);
		if (!s || !s.child) fail();
		if (s.phase === "stopped") return;
		if (s.child.exitCode !== null || s.child.signalCode !== null) {
			s.phase = "stopped";
			return;
		}
		const actual = identity(s.pid);
		if (actual.start !== s.start || !actual.uids.every((x) => x === 10001))
			fail();
		s.phase = "stopping";
		const ended = new Promise((resolve) => s.child.once("exit", resolve));
		s.child.kill("SIGTERM");
		const forced = setTimeout(() => {
			try {
				const now = identity(s.pid);
				if (now.start === s.start) s.child.kill("SIGKILL");
			} catch {}
		}, 100);
		try {
			await Promise.race([
				ended,
				new Promise((_, reject) =>
					setTimeout(() => reject(Error("stop timeout")), 1500),
				),
			]);
			s.phase = "stopped";
			s.child.stdio[4].destroy();
		} finally {
			clearTimeout(forced);
		}
	}
}
`.replace("__JOURNAL_SHA__", EXECUTION_GUEST_JOURNAL_SHA256);
export const EXECUTION_GUEST_BOOTSTRAP_SHA256 = createHash("sha256")
	.update(EXECUTION_GUEST_BOOTSTRAP_SOURCE)
	.digest("hex");
