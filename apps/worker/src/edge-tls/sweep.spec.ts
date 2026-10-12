import { describe, expect, it } from "vitest";

import { EdgeCertificateState } from "@meetploy/db";

import { isSweepDue } from "./sweep.js";

const now = new Date("2026-10-12T12:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);
const MINUTE = 60 * 1000;

describe("isSweepDue", () => {
	it("sweeps hostnames that were never swept", () => {
		expect(
			isSweepDue(
				{ state: EdgeCertificateState.ISSUING, lastSweptAt: null },
				now,
			),
		).toBe(true);
	});

	it("backs off per state", () => {
		expect(
			isSweepDue(
				{ state: EdgeCertificateState.ISSUING, lastSweptAt: ago(MINUTE) },
				now,
			),
		).toBe(false);
		expect(
			isSweepDue(
				{ state: EdgeCertificateState.ISSUING, lastSweptAt: ago(3 * MINUTE) },
				now,
			),
		).toBe(true);
		expect(
			isSweepDue(
				{ state: EdgeCertificateState.FAILED, lastSweptAt: ago(10 * MINUTE) },
				now,
			),
		).toBe(false);
		expect(
			isSweepDue(
				{
					state: EdgeCertificateState.SYNCED,
					lastSweptAt: ago(23 * 60 * MINUTE),
				},
				now,
			),
		).toBe(false);
		expect(
			isSweepDue(
				{
					state: EdgeCertificateState.SYNCED,
					lastSweptAt: ago(25 * 60 * MINUTE),
				},
				now,
			),
		).toBe(true);
	});

	it("never sweeps hostnames waiting for DNS", () => {
		expect(
			isSweepDue(
				{
					state: EdgeCertificateState.WAITING_DNS,
					lastSweptAt: ago(48 * 60 * MINUTE),
				},
				now,
			),
		).toBe(false);
	});
});
