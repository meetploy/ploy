export const STATE_RUNTIME_CODE = `
interface StateUpdateDoc {
  $set?: Record<string, unknown>;
  $unset?: Record<string, unknown>;
  $inc?: Record<string, number>;
  $push?: Record<string, unknown>;
  $pop?: Record<string, 1 | -1>;
}

interface StateBinding {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string) => Promise<void>;
  delete: (key: string) => Promise<void>;
  update: (key: string, update: StateUpdateDoc) => Promise<void>;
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

    async update(key: string, update: StateUpdateDoc): Promise<void> {
      const response = await fetch(serviceUrl + "/state/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stateName, key, update }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("State update failed: " + errorText);
      }
    },
  };
}
`;
