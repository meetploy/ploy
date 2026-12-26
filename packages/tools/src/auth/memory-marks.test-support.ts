import type { AuthMarks } from "./types.js";

/** Marks in memory that go away with the clock of the test. */
export function memoryAuthMarks(): AuthMarks & { keys: () => string[] } {
	const marks = new Map<string, { value: string; endsAt: number }>();
	const find = (key: string) => {
		const mark = marks.get(key);
		return mark && mark.endsAt > Date.now() ? mark : undefined;
	};
	const set = (key: string, value: string, seconds: number) => {
		marks.set(key, { value, endsAt: Date.now() + seconds * 1000 });
	};
	return {
		keys: () => [...marks.keys()].filter((key) => find(key)),
		set: async (key, value, seconds) => {
			await Promise.resolve();
			set(key, value, seconds);
		},
		replace: async (key, value) => {
			await Promise.resolve();
			const mark = find(key);
			if (mark) {
				mark.value = value;
			}
		},
		claim: async (key, value, seconds) => {
			await Promise.resolve();
			if (find(key)) {
				return false;
			}
			set(key, value, seconds);
			return true;
		},
		get: async (key) => {
			await Promise.resolve();
			return find(key)?.value ?? null;
		},
		release: async (key, value) => {
			await Promise.resolve();
			if (find(key)?.value === value) {
				marks.delete(key);
			}
		},
	};
}
