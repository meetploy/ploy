import { describe, expect, it } from "vitest";

import { extractFaq } from "./blog";

describe("extractFaq", () => {
	it("returns the questions and plain-text answers of the FAQ section", () => {
		const markdown = [
			"## Intro",
			"",
			"Text.",
			"",
			"## Frequently Asked Questions",
			"",
			"### Is `ploy dev` free?",
			"",
			"Yes. See the [docs](https://docs.meetploy.com) for **details**.",
			"",
			"### Does it scale?",
			"",
			"It scales",
			"to zero.",
			"",
			"## Get started",
			"",
			"### Not a question",
			"",
			"Ignored.",
		].join("\n");

		expect(extractFaq(markdown)).toEqual([
			{
				question: "Is ploy dev free?",
				answer: "Yes. See the docs for details.",
			},
			{ question: "Does it scale?", answer: "It scales to zero." },
		]);
	});

	it("skips code blocks and questions without an answer", () => {
		const markdown = [
			"## FAQ",
			"",
			"### How do I deploy?",
			"",
			"Push to git.",
			"",
			"```bash",
			"### not a heading",
			"git push",
			"```",
			"",
			"### Empty",
		].join("\n");

		expect(extractFaq(markdown)).toEqual([
			{ question: "How do I deploy?", answer: "Push to git." },
		]);
	});

	it("keeps names in code as written and stops at a divider", () => {
		const markdown = [
			"## FAQ",
			"",
			"### Do I handle `PLOY_AI_TOKEN`?",
			"",
			"No. _Ploy_ sets `PLOY_AI_TOKEN`, and `a * b * c` stays **as it is**.",
			"",
			"---",
			"",
			"- [Try Ploy](https://meetploy.com/signup)",
		].join("\n");

		expect(extractFaq(markdown)).toEqual([
			{
				question: "Do I handle PLOY_AI_TOKEN?",
				answer: "No. Ploy sets PLOY_AI_TOKEN, and a * b * c stays as it is.",
			},
		]);
	});

	it("returns nothing when a post has no FAQ section", () => {
		expect(extractFaq("## Setup\n\n### Step one\n\nDo it.")).toEqual([]);
	});
});
