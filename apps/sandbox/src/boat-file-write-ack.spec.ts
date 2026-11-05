import { expect, test } from "vitest";

import { isBoatFileWriteAck } from "./boat-file-write-ack.js";

const content = "PUBLIC-SYNTHETIC-é-🌱\n";
function acknowledgement(path: string) {
	return {
		ok: true,
		success: true,
		type: "file.written",
		path,
		encoding: "utf8",
		size: Buffer.byteLength(content),
	};
}

test.each([".ploy/secret-env.launch", ".ploy/secret-env", "PUBLIC.txt"])(
	"accepts Boat's home-relative acknowledgement for an absolute home path: %s",
	(path) => {
		expect(
			isBoatFileWriteAck(
				acknowledgement(path),
				`/home/user/${path}`,
				"utf8",
				content,
			),
		).toBe(true);
	},
);

test.each(["PUBLIC.txt", "/home/user/PUBLIC.txt"])(
	"still accepts an exact acknowledgement path: %s",
	(path) => {
		expect(
			isBoatFileWriteAck(acknowledgement(path), path, "utf8", content),
		).toBe(true);
	},
);

test.each([
	["/home/user/PUBLIC.txt", "other.txt"],
	["/home/user/PUBLIC.txt", "/home/other/PUBLIC.txt"],
	["/tmp/PUBLIC.txt", "PUBLIC.txt"],
	["/home/user-other/PUBLIC.txt", "PUBLIC.txt"],
	["PUBLIC.txt", "/home/user/PUBLIC.txt"],
])(
	"rejects unrelated acknowledgement paths for %s",
	(requested, acknowledged) => {
		expect(
			isBoatFileWriteAck(
				acknowledgement(acknowledged),
				requested,
				"utf8",
				content,
			),
		).toBe(false);
	},
);

test.each([
	{ ok: false },
	{ success: false },
	{ type: "file.read" },
	{ encoding: "base64" },
	{ size: 1 },
])(
	"home-relative replies still require every other acknowledgement field: %j",
	(change) => {
		expect(
			isBoatFileWriteAck(
				{ ...acknowledgement("PUBLIC.txt"), ...change },
				"/home/user/PUBLIC.txt",
				"utf8",
				content,
			),
		).toBe(false);
	},
);

test.each([
	["./build-agent.cjs", "build-agent.cjs"],
	[".//job.json", "job.json"],
	["dir/../job.json", "job.json"],
	["/home/user/./job.json", "job.json"],
	["/home/user/.ploy//secret.env", ".ploy/secret.env"],
])(
	"accepts Boat's normalized acknowledgement for %s",
	(requested, acknowledged) => {
		expect(
			isBoatFileWriteAck(
				acknowledgement(acknowledged),
				requested,
				"utf8",
				content,
			),
		).toBe(true);
	},
);

test.each([
	["/home/user/../other/PUBLIC.txt", "../other/PUBLIC.txt"],
	["../PUBLIC.txt", "PUBLIC.txt"],
	["/home/user/PUBLIC.txt", "./other.txt"],
])(
	"rejects normalized acknowledgements outside the requested home path: %s",
	(requested, acknowledged) => {
		expect(
			isBoatFileWriteAck(
				acknowledgement(acknowledged),
				requested,
				"utf8",
				content,
			),
		).toBe(false);
	},
);
