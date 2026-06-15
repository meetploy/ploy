export const CACHE_RUNTIME_CODE = `
interface CacheSetOptions {
  ttl?: number;
}

interface CacheBinding {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string, options?: CacheSetOptions) => Promise<void>;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createCacheRequestError(action: string, endpoint: string, error: unknown): Error {
  const message = "Cache " + action + " failed while calling " + endpoint + ": " + getErrorMessage(error);
  if (error instanceof Error) {
    return new Error(message, { cause: error });
  }
  return new Error(message);
}

async function requestCache(action: string, serviceUrl: string, payload: Record<string, unknown>): Promise<Response> {
  const endpoint = serviceUrl + "/cache/" + action;
  let response: Response;

  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    throw createCacheRequestError(action, endpoint, error);
  }

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      "Cache " + action + " failed (status " + response.status + " " + response.statusText + ") from " + endpoint + ": " + (errorText || "empty response body"),
    );
  }

  return response;
}

export function initializeCache(cacheName: string, serviceUrl: string): CacheBinding {
  return {
    async get(key: string): Promise<string | null> {
      const response = await requestCache("get", serviceUrl, { cacheName, key });
      const result = await response.json();
      return result.value ?? null;
    },

    async set(key: string, value: string, options?: CacheSetOptions): Promise<void> {
      await requestCache("set", serviceUrl, {
        cacheName,
        key,
        value,
        ttl: options?.ttl ?? null,
      });
    },
  };
}
`;
