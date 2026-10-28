import { describe, expect, it } from "vitest";

import { xxhash64 } from "./xxhash64.js";

// Expected values computed with Go: github.com/cespare/xxhash/v2 v2.3.0
// `xxhash.Sum64String(s)` — the library Caddy's `hostByHashing` and
// caddy-lb-spread's `hrw` use. Any drift here means internal calls would land
// on a different pod than the edge routes the same Host to.
const VECTORS: [string, bigint][] = [
	["", 17241709254077376921n],
	["a", 15154266338359012955n],
	["abc", 4952883123889572249n],
	["10.0.1.5:8080myapp.meetploy.app", 8299748074214341127n],
	["10.0.1.6:8080myapp.meetploy.app", 12072092399410088459n],
	["10.0.1.7:8080myapp.meetploy.app", 11925484662943522720n],
	["10.0.1.8:8080myapp.meetploy.app", 7569496927283682286n],
	["Nobody inspects the spammish repetition", 18144624926692707313n],
	["0123456789abcdef0123456789abcdef", 7217744722875508421n],
	[
		"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdefXYZ",
		6563426112686495204n,
	],
	[
		"10.244.3.17:8080my-project---feature-branch.meetploy.app",
		5335733016441706267n,
	],
];

describe("xxhash64", () => {
	it.each(VECTORS)("matches cespare/xxhash for %j", (input, expected) => {
		expect(xxhash64(input)).toBe(expected);
	});

	it("hashes bytes and strings identically", () => {
		const input = "10.0.1.5:8080myapp.meetploy.app";
		expect(xxhash64(new TextEncoder().encode(input))).toBe(xxhash64(input));
	});
});
