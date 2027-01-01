import { expect, it } from "vitest";

import { senderDomains } from "./sender-domains";

it("offers only verified custom domains that can send", () => {
	const domains = [
		{
			id: "platform",
			kind: "platform",
			status: "verified",
			receiveOnly: false,
		},
		{ id: "first", kind: "custom", status: "verified", receiveOnly: false },
		{ id: "only", kind: "custom", status: "verified", receiveOnly: true },
		{ id: "pending", kind: "custom", status: "pending", receiveOnly: false },
		{ id: "failed", kind: "custom", status: "failed", receiveOnly: false },
		{ id: "only-new", kind: "custom", status: "pending", receiveOnly: true },
		{ id: "second", kind: "custom", status: "verified", receiveOnly: false },
	] as const;

	expect(senderDomains([...domains]).map(({ id }) => id)).toEqual([
		"first",
		"second",
	]);
});
