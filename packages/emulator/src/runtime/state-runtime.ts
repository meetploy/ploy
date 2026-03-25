export const STATE_RUNTIME_CODE = `
interface StateUpdateDoc {
  $set?: Record<string, unknown>;
  $unset?: Record<string, unknown>;
  $inc?: Record<string, number>;
  $push?: Record<string, unknown>;
  $pop?: Record<string, 1 | -1>;
}

interface KVNamespaceListOptions {
  prefix?: string;
  limit?: number;
  cursor?: string;
}

interface KVNamespacePutOptions {
  expiration?: number;
  expirationTtl?: number;
  metadata?: unknown;
}

interface KVNamespaceGetMethodOptions {
  type?: "text" | "json" | "arrayBuffer" | "stream";
  cacheTtl?: number;
}

interface StateBinding {
  get(key: string, type?: "text" | KVNamespaceGetMethodOptions): Promise<string | null>;
  get<T = unknown>(key: string, type: "json" | (KVNamespaceGetMethodOptions & { type: "json" })): Promise<T | null>;
  get(key: string, type: "arrayBuffer" | (KVNamespaceGetMethodOptions & { type: "arrayBuffer" })): Promise<ArrayBuffer | null>;
  get(key: string, type: "stream" | (KVNamespaceGetMethodOptions & { type: "stream" })): Promise<ReadableStream | null>;
  get(keys: string[], type?: "text" | KVNamespaceGetMethodOptions): Promise<Map<string, string | null>>;
  get<T = unknown>(keys: string[], type: "json" | (KVNamespaceGetMethodOptions & { type: "json" })): Promise<Map<string, T | null>>;
  get(keys: string[], type: "arrayBuffer" | (KVNamespaceGetMethodOptions & { type: "arrayBuffer" })): Promise<Map<string, ArrayBuffer | null>>;
  get(keys: string[], type: "stream" | (KVNamespaceGetMethodOptions & { type: "stream" })): Promise<Map<string, ReadableStream | null>>;
  getWithMetadata(key: string, type?: "text" | KVNamespaceGetMethodOptions): Promise<{ value: string | null; metadata: unknown | null }>;
  getWithMetadata<T = unknown>(key: string, type: "json" | (KVNamespaceGetMethodOptions & { type: "json" })): Promise<{ value: T | null; metadata: unknown | null }>;
  getWithMetadata(key: string, type: "arrayBuffer" | (KVNamespaceGetMethodOptions & { type: "arrayBuffer" })): Promise<{ value: ArrayBuffer | null; metadata: unknown | null }>;
  getWithMetadata(key: string, type: "stream" | (KVNamespaceGetMethodOptions & { type: "stream" })): Promise<{ value: ReadableStream | null; metadata: unknown | null }>;
  put: (key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream, options?: KVNamespacePutOptions) => Promise<void>;
  set: (key: string, value: string) => Promise<void>;
  delete: (key: string) => Promise<void>;
  list: (options?: KVNamespaceListOptions) => Promise<{ keys: Array<{ name: string; expiration?: number; metadata?: unknown }>; list_complete: boolean; cursor?: string }>;
  update: (key: string, update: StateUpdateDoc) => Promise<void>;
}

interface EncodedStateValue {
  value: string;
  encoding: "text" | "base64";
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createStateRequestError(action: string, endpoint: string, error: unknown): Error {
  const message = "State " + action + " failed while calling " + endpoint + ": " + getErrorMessage(error);
  if (error instanceof Error) {
    return new Error(message, { cause: error });
  }
  return new Error(message);
}

async function requestState(action: string, serviceUrl: string, payload: Record<string, unknown>): Promise<Response> {
  const endpoint = serviceUrl + "/state/" + action;
  let response: Response;

  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    throw createStateRequestError(action, endpoint, error);
  }

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      "State " + action + " failed (status " + response.status + " " + response.statusText + ") from " + endpoint + ": " + (errorText || "empty response body"),
    );
  }

  return response;
}

function createStreamFromArrayBuffer(buffer: ArrayBuffer): ReadableStream {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(buffer));
      controller.close();
    },
  });
}

function base64Encode(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

function base64Decode(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function encodeStateValue(value: string | ArrayBuffer | ArrayBufferView | ReadableStream): Promise<EncodedStateValue> {
  if (typeof value === "string") {
    return { value, encoding: "text" };
  }

  if (value instanceof ArrayBuffer) {
    return { value: base64Encode(new Uint8Array(value)), encoding: "base64" };
  }

  if (ArrayBuffer.isView(value)) {
    return {
      value: base64Encode(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)),
      encoding: "base64",
    };
  }

  const reader = value.getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  while (true) {
    const result = await reader.read();
    if (result.done) {
      break;
    }

    const chunk = result.value instanceof Uint8Array ? result.value : new Uint8Array(result.value);
    chunks.push(chunk);
    totalLength += chunk.byteLength;
  }

  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { value: base64Encode(merged), encoding: "base64" };
}

function decodeStateValue(
  storedValue: string | null,
  encoding: string,
  type: "text" | "json" | "arrayBuffer" | "stream"
): unknown | null {
  if (storedValue === null) {
    return null;
  }

  const bytes = encoding === "base64" ? base64Decode(storedValue) : new TextEncoder().encode(storedValue);

  if (type === "arrayBuffer") {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  if (type === "stream") {
    return createStreamFromArrayBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  }

  const text = encoding === "base64" ? new TextDecoder().decode(bytes) : storedValue;
  if (type === "json") {
    return JSON.parse(text);
  }

  return text;
}

function resolveExpiration(options?: KVNamespacePutOptions): number | null {
  if (!options) {
    return null;
  }

  if (options.expiration !== undefined && options.expirationTtl !== undefined) {
    throw new Error("KV put failed: specify either expiration or expirationTtl, not both");
  }

  if (options.expiration !== undefined) {
    return options.expiration;
  }

  if (options.expirationTtl !== undefined) {
    return Math.floor(Date.now() / 1000) + options.expirationTtl;
  }

  return null;
}

function resolveGetType(options?: "text" | "json" | "arrayBuffer" | "stream" | KVNamespaceGetMethodOptions): "text" | "json" | "arrayBuffer" | "stream" {
  if (!options) {
    return "text";
  }

  if (typeof options === "string") {
    return options;
  }

  return options.type ?? "text";
}

export function initializeState(stateName: string, serviceUrl: string): StateBinding {
  return {
    async get(keyOrKeys: string | string[], options?: "text" | "json" | "arrayBuffer" | "stream" | KVNamespaceGetMethodOptions): Promise<unknown> {
      const type = resolveGetType(options);
      if (Array.isArray(keyOrKeys)) {
        const entries = await Promise.all(
          keyOrKeys.map(async (key) => {
            const value = await this.get(key, type);
            return [key, value] as const;
          }),
        );
        return new Map(entries);
      }

      const response = await requestState("get", serviceUrl, { stateName, key: keyOrKeys });
      const result = await response.json();
      return decodeStateValue(result.value ?? null, result.encoding ?? "text", type);
    },

    async getWithMetadata(key: string, options?: "text" | "json" | "arrayBuffer" | "stream" | KVNamespaceGetMethodOptions): Promise<{ value: unknown | null; metadata: unknown | null }> {
      const type = resolveGetType(options);
      const response = await requestState("get-with-metadata", serviceUrl, { stateName, key });
      const result = await response.json();
      return {
        value: decodeStateValue(result.value ?? null, result.encoding ?? "text", type),
        metadata: result.metadata ?? null,
      };
    },

    async put(key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream, options?: KVNamespacePutOptions): Promise<void> {
      const encoded = await encodeStateValue(value);
      await requestState("set", serviceUrl, {
        stateName,
        key,
        value: encoded.value,
        encoding: encoded.encoding,
        metadata: options?.metadata ?? null,
        expiration: resolveExpiration(options),
      });
    },

    async set(key: string, value: string): Promise<void> {
      await this.put(key, value);
    },

    async delete(key: string): Promise<void> {
      await requestState("delete", serviceUrl, { stateName, key });
    },

    async list(options?: KVNamespaceListOptions): Promise<{ keys: Array<{ name: string; expiration?: number; metadata?: unknown }>; list_complete: boolean; cursor?: string }> {
      const response = await requestState("list", serviceUrl, {
        stateName,
        prefix: options?.prefix,
        limit: options?.limit,
        cursor: options?.cursor,
      });
      const result = await response.json();
      return {
        keys: result.keys,
        list_complete: result.list_complete,
        cursor: result.cursor || undefined,
      };
    },

    async update(key: string, update: StateUpdateDoc): Promise<void> {
      await requestState("update", serviceUrl, { stateName, key, update });
    },
  };
}
`;
