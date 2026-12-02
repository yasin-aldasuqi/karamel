/**
 * Reminders while Karamel is closed: the browser side of Web Push.
 *
 * The browser subscribes with the push service (Apple's, Google's, ...) and registers that
 * subscription with Karamel's server (server/), which then wakes the device at the right
 * times. All calls go to /api on the website's own origin; the website forwards them to the
 * server (see next.config.ts), so the CSP stays connect-src 'self'.
 */
import type { PushSchedule } from "./pushSchedules";
import { readSetting, removeSetting, storageKey, writeSetting } from "./storage";

const DEVICE_SETTING = "push-device";
export const PUSH_DEVICE_STORAGE_KEY = storageKey(DEVICE_SETTING);

/** The server's id for this device and the secret key that proves it is this device. */
export type PushDevice = { deviceId: string; secret: string; endpoint: string };

export type PushSupport = "supported" | "needs-home-screen" | "unsupported";

/**
 * - denied: notifications are blocked for Karamel.
 * - no-worker: the service worker is not running.
 * - device: the browser or phone refused to create the push subscription.
 * - server: Karamel's server could not be reached or refused the request.
 * - unexpected: anything else.
 */
export type PushProblem = "denied" | "no-worker" | "device" | "server" | "unexpected";

/** Where turning push on (or syncing) failed. */
export type PushStep = "permission" | "service-worker" | "public-key" | "subscribe" | "register" | "sync";

export class PushError extends Error {
  /** `detail`: the browser's or server's own error, shown to the user to make problems diagnosable. */
  constructor(
    readonly problem: PushProblem,
    readonly step?: PushStep,
    readonly detail?: string,
  ) {
    super(detail ? `${problem} at ${step}: ${detail}` : problem);
  }
}

/** A short, readable description of any thrown value, for example "NotAllowedError: ...". */
export function describeError(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/**
 * iPhone and iPad offer Web Push only to web apps added to the Home Screen. Safari there has
 * `navigator.standalone` (false in the browser), which tells that case apart from a browser
 * that cannot do push at all.
 */
export function pushSupport(): PushSupport {
  if (typeof window === "undefined") return "unsupported";
  if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) return "supported";
  if ((navigator as Navigator & { standalone?: boolean }).standalone === false) return "needs-home-screen";
  return "unsupported";
}

/** Whether this website was built with a push server (KARAMEL_API_URL, see next.config.ts). */
export function pushServerConfigured(): boolean {
  return process.env.KARAMEL_PUSH_SERVER === "on";
}

/** The server's VAPID public key, or null when it cannot be reached. */
export async function serverPublicKey(): Promise<string | null> {
  try {
    const response = await fetch("/api/push/public-key");
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const key = (body as { publicKey?: unknown } | null)?.publicKey;
    return typeof key === "string" && /^[A-Za-z0-9_-]{80,100}$/.test(key) ? key : null;
  } catch {
    return null;
  }
}

/** The saved device, or null. Saved data is untrusted. */
export function savedDevice(): PushDevice | null {
  try {
    const raw: unknown = JSON.parse(readSetting(DEVICE_SETTING) ?? "null");
    const { deviceId, secret, endpoint } = (raw ?? {}) as Record<string, unknown>;
    return typeof deviceId === "string" && typeof secret === "string" && typeof endpoint === "string"
      ? { deviceId, secret, endpoint }
      : null;
  } catch {
    return null;
  }
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

function sameBytes(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  // Not every browser fills in subscription.options, so a missing key counts as different.
  if (!a || a.byteLength !== b.length) return false;
  const view = new Uint8Array(a);
  return view.every((byte, i) => byte === b[i]);
}

/** The service worker (public/sw.js). It only runs in production builds, so do not wait forever. */
async function workerRegistration(timeoutMs = 10_000): Promise<ServiceWorkerRegistration> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new PushError("no-worker", "service-worker", `Not ready after ${timeoutMs / 1000} s`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([navigator.serviceWorker.ready, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The server's answer as "HTTP 400: <first part of the body>", for error details. */
async function describeResponse(response: Response): Promise<string> {
  const body = await response.text().catch(() => "");
  return `HTTP ${response.status}${body ? `: ${body.slice(0, 160)}` : ""}`;
}

async function register(subscription: PushSubscription): Promise<PushDevice> {
  let response: Response;
  try {
    response = await fetch("/api/devices", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subscription: subscription.toJSON() }),
    });
  } catch (error) {
    throw new PushError("server", "register", describeError(error));
  }
  if (!response.ok) throw new PushError("server", "register", await describeResponse(response));
  const body = (await response.json()) as { deviceId?: unknown; secret?: unknown };
  if (typeof body.deviceId !== "string" || typeof body.secret !== "string") {
    throw new PushError("server", "register", "The answer has no device id or secret");
  }
  const device = { deviceId: body.deviceId, secret: body.secret, endpoint: subscription.endpoint };
  writeSetting(DEVICE_SETTING, JSON.stringify(device));
  return device;
}

/** What the page gets ready before the tap, so the tap can go straight to subscribing. */
export type PushPreparation = { registration: ServiceWorkerRegistration; publicKey: string | null };

/**
 * Done when the page loads, not on the tap: waits for the service worker, fetches the server's
 * key, and drops a subscription made with other server keys (subscribing again with new keys
 * would fail while it exists). None of this needs a tap.
 */
export async function preparePush(): Promise<PushPreparation> {
  const registration = await workerRegistration();
  const publicKey = await serverPublicKey();
  if (publicKey) {
    const existing = await registration.pushManager.getSubscription().catch(() => null);
    if (existing && !sameBytes(existing.options?.applicationServerKey, base64UrlToBytes(publicKey))) {
      await existing.unsubscribe().catch(() => false);
    }
  }
  return { registration, publicKey };
}

/**
 * Turns push on. Must be called from a tap or click. Safari lets a Home Screen web app ask for
 * notification permission and subscribe only in direct response to a tap, so the tap asks
 * permission and then subscribes right away, with everything else prepared beforehand
 * (`preparePush`). If subscribe() finds an existing subscription with the same key, it
 * returns that one.
 */
export async function turnOnPush(prepared?: PushPreparation | null): Promise<PushDevice> {
  let permission: NotificationPermission;
  try {
    permission = await Notification.requestPermission();
  } catch (error) {
    throw new PushError("device", "permission", describeError(error));
  }
  if (permission !== "granted") throw new PushError("denied", "permission", `Permission is "${permission}"`);

  const ready = prepared ?? (await preparePush());
  const publicKey = ready.publicKey ?? (await serverPublicKey());
  if (!publicKey) throw new PushError("server", "public-key", "No key from /api/push/public-key");

  let subscription: PushSubscription;
  try {
    subscription = await ready.registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToBytes(publicKey),
    });
  } catch (error) {
    throw new PushError("device", "subscribe", describeError(error));
  }
  return register(subscription);
}

/** Turns push off: the server forgets this device, and the browser drops the subscription. */
export async function turnOffPush(): Promise<void> {
  const device = savedDevice();
  removeSetting(DEVICE_SETTING);
  if (device) {
    // If this fails, the push service reports the subscription as gone on the next push,
    // and the server forgets the device then.
    await fetch(`/api/devices/${encodeURIComponent(device.deviceId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${device.secret}` },
    }).catch(() => {});
  }
  try {
    const subscription = await (await workerRegistration(2_000)).pushManager.getSubscription();
    await subscription?.unsubscribe();
  } catch {
    // No worker or no subscription: nothing to drop.
  }
}

/**
 * On load: is push still on? The browser may have dropped or replaced the subscription
 * (for example after the user cleared site data); a replaced one is registered again.
 */
export async function checkPushDevice(): Promise<PushDevice | null> {
  const device = savedDevice();
  if (!device) return null;
  try {
    const subscription = await (await workerRegistration(5_000)).pushManager.getSubscription();
    if (!subscription || Notification.permission !== "granted") {
      removeSetting(DEVICE_SETTING);
      return null;
    }
    return subscription.endpoint === device.endpoint ? device : await register(subscription);
  } catch {
    return device; // Cannot check now (offline, worker still starting): keep it.
  }
}

function putSchedules(device: PushDevice, schedules: readonly PushSchedule[]): Promise<Response> {
  return fetch(`/api/devices/${encodeURIComponent(device.deviceId)}/schedules`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${device.secret}` },
    body: JSON.stringify({ schedules }),
  });
}

/**
 * Sends the whole list of reminder times. Returns "off" when push turned out to be off.
 * A 401 means the server forgot this device (for example after the push service reported it
 * gone): register the current subscription again and retry once.
 */
export async function syncPushSchedules(schedules: readonly PushSchedule[]): Promise<"synced" | "off"> {
  let device = savedDevice();
  if (!device) return "off";
  let response = await putSchedules(device, schedules);
  if (response.status === 401) {
    const subscription = await (await workerRegistration(5_000)).pushManager.getSubscription();
    if (!subscription) {
      removeSetting(DEVICE_SETTING);
      return "off";
    }
    device = await register(subscription);
    response = await putSchedules(device, schedules);
  }
  if (!response.ok) throw new PushError("server", "sync", await describeResponse(response));
  return "synced";
}
