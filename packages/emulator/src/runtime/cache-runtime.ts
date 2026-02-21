export const CACHE_RUNTIME_CODE = `
interface CacheBinding {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string, opts: { ttl: number }) => Promise<void>;
  delete: (key: string) => Promise<void>;
}

export function initializeCache(cacheName: string, serviceUrl: string): CacheBinding {
  return {
    async get(key: string): Promise<string | null> {
      const response = await fetch(serviceUrl + "/cache/get", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cacheName, key }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("Cache get failed: " + errorText);
      }

      const result = await response.json();
      return result.value ?? null;
    },

    async set(key: string, value: string, opts: { ttl: number }): Promise<void> {
      const response = await fetch(serviceUrl + "/cache/set", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cacheName, key, value, ttl: opts.ttl }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("Cache set failed: " + errorText);
      }
    },

    async delete(key: string): Promise<void> {
      const response = await fetch(serviceUrl + "/cache/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cacheName, key }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("Cache delete failed: " + errorText);
      }
    },
  };
}
`;
