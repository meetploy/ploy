import type { StateManager } from "@/types.js";
import type { StateBinding, StateUpdateOperation } from "@meetploy/types";

/**
 * Creates a StateManager that wraps a raw StateBinding with JSON helpers.
 */
export function createStateManager(binding: StateBinding): StateManager {
	return {
		get(key: string): Promise<string | null> {
			return binding.get(key);
		},

		set(key: string, value: string): Promise<void> {
			return binding.set(key, value);
		},

		delete(key: string): Promise<void> {
			return binding.delete(key);
		},

		update(key: string, operations: StateUpdateOperation[]): Promise<void> {
			return binding.update(key, operations);
		},

		async getJSON<T>(key: string): Promise<T | null> {
			const raw = await binding.get(key);
			if (raw === null) {
				return null;
			}
			return JSON.parse(raw) as T;
		},

		async setJSON(key: string, value: unknown): Promise<void> {
			await binding.set(key, JSON.stringify(value));
		},
	};
}
