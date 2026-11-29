import type { MergeConflict } from "./model.js";

/**
 * A key for one card the web app creates. Sending it again after a lost reply returns the card the first request made.
 * getRandomValues, unlike randomUUID, also works when the board is opened over plain http on another machine.
 */
export const newIdempotencyKey = () =>
  `ui:${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`/api${path}`, {
    ...options,
    headers: options?.body ? { "Content-Type": "application/json" } : undefined,
  });
  // The server's TOPIARY_TOKEN is missing or changed. /api/ reaches the server under the Vite dev proxy too.
  if (response.status === 401) {
    location.assign("/api/sign-in");
    return new Promise<T>(() => {});
  }
  const data = await response.json();
  if (!response.ok) {
    const failure = new Error(
      data.error ?? `Request failed (${response.status})`,
    ) as Error & { conflict?: MergeConflict };
    if (data.code === "merge_conflict" && Array.isArray(data.files))
      failure.conflict = data as MergeConflict;
    throw failure;
  }
  return data as T;
}
// Shared by every model picker; listing spawns Pi, so only ask once a model field is used. A failure is retried next time.
let modelList: Promise<{ models: string[]; error?: string }> | undefined;
export function listModels(): Promise<{ models: string[]; error?: string }> {
  const request = (modelList ??= api<{ models: string[]; error?: string }>(
    "/models",
  ).catch((err) => ({ models: [], error: String(err) })));
  void request.then((result) => {
    if (result.error && modelList === request) modelList = undefined;
  });
  return request;
}
/** "5m", "3h", "2d": the footer only needs a rough age; the exact time is in the tooltip. */
export const ago = (value: string) => {
  const minutes = Math.max(0, (Date.now() - new Date(value).getTime()) / 60000);
  if (minutes < 60) return `${Math.floor(minutes)}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
};
export const date = (value: string) =>
  new Date(value).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
