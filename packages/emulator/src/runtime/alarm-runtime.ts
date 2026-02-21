export const ALARM_RUNTIME_CODE = `
export function initializeAlarm(alarmName, serviceUrl) {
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
      const response = await fetch(serviceUrl + "/alarm/set", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alarmName, id, scheduledTime: ts, payload, intervalMs }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("Alarm set failed: " + errorText);
      }
    },

    async get(id) {
      const response = await fetch(serviceUrl + "/alarm/get", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alarmName, id }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("Alarm get failed: " + errorText);
      }

      const result = await response.json();
      return result.alarm ?? null;
    },

    async delete(id) {
      const response = await fetch(serviceUrl + "/alarm/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alarmName, id }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("Alarm delete failed: " + errorText);
      }
    },
  };
}
`;
