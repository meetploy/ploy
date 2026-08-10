export const TIMER_RUNTIME_CODE = `
export function initializeTimer(timerName, serviceUrl) {
  function parseOptions(options) {
    if (options === undefined || options === null) {
      return { payload: undefined, intervalMs: undefined };
    }
    if (typeof options === "object" && options !== null && ("payload" in options || "intervalMs" in options)) {
      return { payload: options.payload, intervalMs: options.intervalMs };
    }
    return { payload: options, intervalMs: undefined };
  }

  return {
    async set(id, scheduledTime, options) {
      const ts = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
      const { payload, intervalMs } = parseOptions(options);
      const response = await fetch(serviceUrl + "/timer/set", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ timerName, id, scheduledTime: ts, payload, intervalMs }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("Timer set failed: " + errorText);
      }
    },

    async get(id) {
      const response = await fetch(serviceUrl + "/timer/get", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ timerName, id }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("Timer get failed: " + errorText);
      }

      const result = await response.json();
      return result.timer ?? null;
    },

    async delete(id) {
      const response = await fetch(serviceUrl + "/timer/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ timerName, id }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("Timer delete failed: " + errorText);
      }
    },
  };
}
`;
