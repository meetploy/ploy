import { describe, expect, it } from "vitest";

import {
	isAllowedEmailHeader,
	isSenderAllowed,
	matchEmailRoute,
	MAX_WORKER_EMAIL_RECIPIENTS,
	normalizeEmailPattern,
	parseEmailHeaders,
	parseMailbox,
	parseWorkerEmail,
	removeEmailSubjectTag,
	tagEmailSubject,
	untaggedEmailAddress,
	WorkerEmailError,
	type WorkerEmailSenderPolicy,
} from "./email.js";

const openPolicy: WorkerEmailSenderPolicy = {
	defaultFrom: "Acme <hello@acme.ploy.email>",
	allowedFrom: [],
	receive: [],
};

function errorCode(run: () => unknown): string | undefined {
	try {
		run();
	} catch (error) {
		return error instanceof WorkerEmailError ? error.code : "unexpected";
	}
	return undefined;
}

describe("email subject tags", () => {
	const jane = parseMailbox('"Jane [Doe]" <jane@example.com>')!;

	it("puts the sender in front of the subject", () => {
		expect(tagEmailSubject(" Hi ", jane)).toBe(
			"[Jane Doe <jane@example.com>] Hi",
		);
		expect(tagEmailSubject("Hi", parseMailbox("jane@example.com")!)).toBe(
			"[jane@example.com] Hi",
		);
	});

	it("removes the tag of the address from a reply subject", () => {
		expect(
			removeEmailSubjectTag(
				"Re: [Jane Doe <JANE@example.com>] Hi",
				"jane@example.com",
			),
		).toBe("Re: Hi");
		expect(
			removeEmailSubjectTag("RE: [jane@example.com] Hi", "jane@example.com"),
		).toBe("RE: Hi");
	});

	it("keeps other bracketed text", () => {
		expect(
			removeEmailSubjectTag(
				"Re: [Ticket 4] [notjane@example.com] Hi",
				"jane@example.com",
			),
		).toBe("Re: [Ticket 4] [notjane@example.com] Hi");
	});
});

describe("parseMailbox", () => {
	it("parses bare and named addresses", () => {
		expect(parseMailbox("Jane@Example.COM")).toMatchObject({
			name: null,
			address: "Jane@example.com",
		});
		expect(parseMailbox('"Acme Support" <help@acme.com>')).toMatchObject({
			name: "Acme Support",
			address: "help@acme.com",
		});
	});

	it("rejects header injection and invalid addresses", () => {
		expect(parseMailbox("a@b.com\r\nBcc: x@y.com")).toBeNull();
		expect(parseMailbox("no-at-sign")).toBeNull();
		expect(parseMailbox("a@localhost")).toBeNull();
	});
});

describe("normalizeEmailPattern", () => {
	it("accepts exact addresses and domain wildcards", () => {
		expect(normalizeEmailPattern(" Support@Acme.com ")).toBe(
			"support@acme.com",
		);
		expect(normalizeEmailPattern("*@In.Acme.com")).toBe("*@in.acme.com");
	});

	it("rejects other patterns", () => {
		for (const pattern of ["*", "*@", "sup*@acme.com", "Name <a@acme.com>"]) {
			expect(normalizeEmailPattern(pattern), pattern).toBeNull();
		}
	});
});

describe("matchEmailRoute", () => {
	const routes = [
		{ pattern: "*@acme.com", project: "catch-all" },
		{ pattern: "support@acme.com", project: "support" },
	];

	it("prefers an exact address over a wildcard", () => {
		expect(matchEmailRoute(routes, "Support@acme.com")?.project).toBe(
			"support",
		);
		expect(matchEmailRoute(routes, "sales@acme.com")?.project).toBe(
			"catch-all",
		);
	});

	it("does not match subdomains or other domains", () => {
		expect(matchEmailRoute(routes, "a@in.acme.com")).toBeNull();
		expect(matchEmailRoute(routes, "a@notacme.com")).toBeNull();
	});

	it("routes a +tag to the address without it", () => {
		expect(matchEmailRoute(routes, "Support+Order-42@acme.com")?.project).toBe(
			"support",
		);
		expect(
			matchEmailRoute(
				[...routes, { pattern: "support+vip@acme.com", project: "vip" }],
				"support+vip@acme.com",
			)?.project,
		).toBe("vip");
	});
});

describe("untaggedEmailAddress", () => {
	it("drops the +tag of the local part", () => {
		expect(untaggedEmailAddress("Support+a+b@Acme.com")).toBe(
			"support@acme.com",
		);
		expect(untaggedEmailAddress("support@acme.com")).toBe("support@acme.com");
		expect(untaggedEmailAddress("+tag@acme.com")).toBe("+tag@acme.com");
	});
});

describe("isSenderAllowed", () => {
	it("allows any sender without allowed_from", () => {
		expect(isSenderAllowed(openPolicy, "anyone@other.com")).toBe(true);
	});

	it("allows listed senders, the default sender and receive addresses", () => {
		const policy: WorkerEmailSenderPolicy = {
			defaultFrom: "Acme <hello@acme.ploy.email>",
			allowedFrom: ["*@mail.acme.com"],
			receive: ["support@acme.ploy.email"],
		};
		expect(isSenderAllowed(policy, "news@mail.acme.com")).toBe(true);
		expect(isSenderAllowed(policy, "hello@acme.ploy.email")).toBe(true);
		expect(isSenderAllowed(policy, "support@acme.ploy.email")).toBe(true);
		expect(isSenderAllowed(policy, "other@acme.ploy.email")).toBe(false);
		expect(isSenderAllowed(policy, "support+42@acme.ploy.email")).toBe(true);
	});
});

describe("isAllowedEmailHeader", () => {
	it("allows threading, list and custom X- headers", () => {
		for (const name of ["In-Reply-To", "References", "List-Id", "X-Campaign"]) {
			expect(isAllowedEmailHeader(name), name).toBe(true);
		}
	});

	it("refuses headers that identify or route the message", () => {
		for (const name of [
			"From",
			"Sender",
			"Return-Path",
			"DKIM-Signature",
			"X-Ploy-Project",
			"X-SES-Tenant",
		]) {
			expect(isAllowedEmailHeader(name), name).toBe(false);
		}
	});

	it("refuses multi-line header values", () => {
		expect(
			errorCode(() => parseEmailHeaders({ "X-Note": "a\r\nBcc: x@y.com" })),
		).toBe("invalid_request");
	});
});

describe("parseWorkerEmail", () => {
	const message = { to: "jane@example.com", subject: "Hi", text: "Hello" };

	it("defaults the sender and normalizes recipients", () => {
		const email = parseWorkerEmail(
			{
				...message,
				to: ["Jane@Example.com", "john@example.com"],
				cc: "ops@example.com",
				headers: { "X-Order": "1234" },
			},
			openPolicy,
		);
		expect(email).toMatchObject({
			from: { name: "Acme", address: "hello@acme.ploy.email" },
			to: ["jane@example.com", "john@example.com"],
			cc: ["ops@example.com"],
			bcc: [],
			headers: { "X-Order": "1234" },
		});
	});

	it("returns a stable code for every refusal", () => {
		const policy = { ...openPolicy, allowedFrom: ["*@acme.ploy.email"] };
		const cases: [unknown, string][] = [
			["not an object", "invalid_request"],
			[{ ...message, from: "x@other.com" }, "sender_not_allowed"],
			[{ ...message, from: "not-an-address" }, "invalid_sender"],
			[{ ...message, to: [] }, "invalid_recipient"],
			[{ ...message, to: ["ok@example.com", "bad"] }, "invalid_recipient"],
			[
				{
					...message,
					to: Array.from(
						{ length: MAX_WORKER_EMAIL_RECIPIENTS + 1 },
						(_, i) => `user${i}@example.com`,
					),
				},
				"too_many_recipients",
			],
			[{ ...message, subject: "" }, "invalid_request"],
			[{ ...message, subject: "a\nb" }, "invalid_request"],
			[{ to: "jane@example.com", subject: "Hi" }, "invalid_request"],
			[{ ...message, headers: { From: "x@y.com" } }, "invalid_request"],
		];
		for (const [input, code] of cases) {
			expect(
				errorCode(() => parseWorkerEmail(input, policy)),
				JSON.stringify(input).slice(0, 80),
			).toBe(code);
		}
	});

	it("requires a sender when ploy.yaml has no default", () => {
		expect(
			errorCode(() =>
				parseWorkerEmail(message, { ...openPolicy, defaultFrom: null }),
			),
		).toBe("invalid_sender");
	});
});
