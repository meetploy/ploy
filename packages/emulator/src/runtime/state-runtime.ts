export const STATE_RUNTIME_CODE = `
interface StateUpdateOperation {
  op: "set" | "remove" | "append";
  path: string;
  value?: unknown;
}

interface StateBinding {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string) => Promise<void>;
  delete: (key: string) => Promise<void>;
  update: (key: string, operations: StateUpdateOperation[]) => Promise<void>;
}

export function initializeState(stateName: string, serviceUrl: string): StateBinding {
  return {
    async get(key: string): Promise<string | null> {
      const response = await fetch(serviceUrl + "/state/get", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stateName, key }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("State get failed: " + errorText);
      }

      const result = await response.json();
      return result.value ?? null;
    },

    async set(key: string, value: string): Promise<void> {
      const response = await fetch(serviceUrl + "/state/set", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stateName, key, value }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("State set failed: " + errorText);
      }
    },

    async delete(key: string): Promise<void> {
      const response = await fetch(serviceUrl + "/state/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stateName, key }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("State delete failed: " + errorText);
      }
    },

    async update(key: string, operations: StateUpdateOperation[]): Promise<void> {
      const response = await fetch(serviceUrl + "/state/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stateName, key, operations }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("State update failed: " + errorText);
      }
    },
  };
}
`;
