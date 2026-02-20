export const ALARM_RUNTIME_CODE = `
interface AlarmBinding {
  set: (id: string, scheduledTime: Date | number, payload?: unknown) => Promise<void>;
  get: (id: string) => Promise<{ id: string; scheduledTime: number; payload?: unknown } | null>;
  delete: (id: string) => Promise<void>;
}

export function initializeAlarm(alarmName: string, serviceUrl: string): AlarmBinding {
  return {
    async set(id: string, scheduledTime: Date | number, payload?: unknown): Promise<void> {
      const ts = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
      const response = await fetch(serviceUrl + "/alarm/set", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alarmName, id, scheduledTime: ts, payload }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error("Alarm set failed: " + errorText);
      }
    },

    async get(id: string): Promise<{ id: string; scheduledTime: number; payload?: unknown } | null> {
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

    async delete(id: string): Promise<void> {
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
