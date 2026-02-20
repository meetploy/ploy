export const FS_RUNTIME_CODE = `
interface FileStoragePutOptions {
  contentType?: string;
}

interface FileStorageListOptions {
  prefix?: string;
  limit?: number;
}

interface FileStorageObject {
  body: string;
  contentType: string;
  size: number;
}

interface FileStorageKey {
  key: string;
  size: number;
  contentType: string;
}

interface FileStorageListResult {
  keys: FileStorageKey[];
}

interface FileStorageBinding {
  put: (key: string, value: string, options?: FileStoragePutOptions) => Promise<void>;
  get: (key: string) => Promise<FileStorageObject | null>;
  delete: (key: string) => Promise<void>;
  list: (options?: FileStorageListOptions) => Promise<FileStorageListResult>;
}

export function initializeFileStorage(fsName: string, serviceUrl: string): FileStorageBinding {
  return {
    async put(key: string, value: string, options?: FileStoragePutOptions): Promise<void> {
      const response = await fetch(serviceUrl + "/fs/put", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fsName,
          key,
          value,
          contentType: options?.contentType || "application/octet-stream",
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("File storage put failed: " + errorText);
      }
    },

    async get(key: string): Promise<FileStorageObject | null> {
      const response = await fetch(serviceUrl + "/fs/get", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fsName, key }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("File storage get failed: " + errorText);
      }

      const result = await response.json();
      if (result.found === false) {
        return null;
      }
      return {
        body: result.body,
        contentType: result.contentType,
        size: result.size,
      };
    },

    async delete(key: string): Promise<void> {
      const response = await fetch(serviceUrl + "/fs/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fsName, key }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("File storage delete failed: " + errorText);
      }
    },

    async list(options?: FileStorageListOptions): Promise<FileStorageListResult> {
      const response = await fetch(serviceUrl + "/fs/list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fsName,
          prefix: options?.prefix,
          limit: options?.limit,
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("File storage list failed: " + errorText);
      }

      const result = await response.json();
      return { keys: result.keys };
    },
  };
}
`;
