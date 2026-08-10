import { InvalidArgumentError } from "commander";

export function parseIntStrict(value: string): number {
	const parsed = parseInt(value, 10);
	if (Number.isNaN(parsed)) {
		throw new InvalidArgumentError("Expected a number.");
	}
	return parsed;
}

export function parsePositiveInt(value: string): number {
	const parsed = parseIntStrict(value);
	if (parsed <= 0) {
		throw new InvalidArgumentError("Expected a positive number.");
	}
	return parsed;
}
