import { expect, test } from "vitest";

import { shortid } from "./schema.js";

// Build log order is id order (ORDER BY id on a COLLATE "C" column). That is
// only correct if ids from one process are strictly increasing under byte-wise
// comparison, including ids generated within the same nanosecond.
test("ids from one process sort strictly in generation order", () => {
	const ids = Array.from({ length: 200_000 }, () => shortid());
	const inversions = ids.filter(
		(id, i) =>
			i > 0 && Buffer.compare(Buffer.from(ids[i - 1]), Buffer.from(id)) >= 0,
	).length;
	expect(inversions).toBe(0);
});
