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

export function initializeState(stateName: string, serviceUrl: string): StateBinding {
  return {
    async get(key: string): Promise<string | null> {
      const response = await requestState("get", serviceUrl, { stateName, key });
      const result = await response.json();
      return result.value ?? null;
    },

    async set(key: string, value: string): Promise<void> {
      await requestState("set", serviceUrl, { stateName, key, value });
    },

    async delete(key: string): Promise<void> {
      await requestState("delete", serviceUrl, { stateName, key });
    },

    async update(key: string, update: StateUpdateDoc): Promise<void> {
      await requestState("update", serviceUrl, { stateName, key, update });
    },
  };
}
`;
