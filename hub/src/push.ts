// Notifications to the user's devices, sent from here (2026-12-03, mac-free). Each runner decides when one of its
// conversations deserves a notification and builds the payload (runner/apns.py); it hands it to POST /sync/push, and
// this sends it to every device the app registered, through APNs over HTTP/2 from the Worker. The badge is the sum of
// every machine's unread count, which each runner reports with its pushes. Before, each runner sent its own with its
// own copy of the key and devices, and only the work Mac had them.

import type { api } from "@agentix/protocol";
import type { Row, Sql } from "./board";

const HOSTS: Record<string, string> = { production: "https://api.push.apple.com", sandbox: "https://api.sandbox.push.apple.com" };
const INVALID = new Set(["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"]);
/** Apple refuses a new provider token more than once in 20 minutes and an old one after an hour. */
const JWT_SECONDS = 45 * 60;

/** The APNS secret: {key_id, team_id, key} with the .p8 key's PEM text. */
export interface ApnsKey { key_id: string; team_id: string; key: string }

/** What a runner hands over: a payload ready for APNs, and its own unread count for the badge. */
/** A notification a runner hands over (`POST /sync/push`). */
export type Push = api.SyncPush;

export type PushPost = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string }) => Promise<Response>;

export class Pusher {
  /** `topic` is the app's bundle id (APNS_TOPIC in wrangler.jsonc). */
  constructor(private sql: Sql, private secret: string | undefined, private log: (kind: string, data: Row) => void, private topic = "",
              private post: PushPost = (url, init) => fetch(url, init)) {
    sql.exec("CREATE TABLE IF NOT EXISTS push_devices (id TEXT PRIMARY KEY, token TEXT NOT NULL, platform TEXT NOT NULL DEFAULT '', env TEXT NOT NULL DEFAULT 'production', updated REAL NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS push_unread (machine TEXT PRIMARY KEY, n INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS push_jwt (id INTEGER PRIMARY KEY CHECK (id = 1), token TEXT NOT NULL, iat INTEGER NOT NULL)");
  }

  devices(): Row[] {
    return this.sql.exec("SELECT id, token, platform, env, updated FROM push_devices ORDER BY id").toArray();
  }

  register(body: Row): void {
    const id = String(body.device_id ?? "").trim();
    const token = String(body.token ?? "").trim();
    if (!id || !token) return;
    const env = String(body.env ?? "production").toLowerCase() === "sandbox" ? "sandbox" : "production";
    this.sql.exec("INSERT OR REPLACE INTO push_devices (id, token, platform, env, updated) VALUES (?, ?, ?, ?, ?)",
      id, token, String(body.platform ?? ""), env, Date.now() / 1000);
  }

  forget(id: string): void {
    this.sql.exec("DELETE FROM push_devices WHERE id = ?", id);
  }

  /** The badge: every machine's unread conversations, `machine`'s count replaced by `n` when given. */
  badge(machine: string, n?: number | null): number {
    if (typeof n === "number" && Number.isFinite(n)) {
      this.sql.exec("INSERT OR REPLACE INTO push_unread (machine, n) VALUES (?, ?)", machine, Math.max(0, Math.floor(n)));
    }
    return Number(this.sql.exec("SELECT coalesce(sum(n), 0) AS n FROM push_unread").toArray()[0].n) || 0;
  }

  /** Sends one push from `machine` to every device. */
  async send(machine: string, push: Push): Promise<Row> {
    const payload = structuredClone(push.payload ?? {});
    const hasBadge = typeof push.badge === "number";
    const total = this.badge(machine, push.badge);
    if (hasBadge) {
      if (push.push_type === "alert") payload.aps = { ...(payload.aps ?? {}), badge: total };
      else payload.swarm_badge = total;
    }
    const devices = this.devices();
    if (!this.secret) {
      this.log("push_unconfigured", { machine });
      return { sent: 0, devices: devices.length, error: "APNS secret not set" };
    }
    const body = JSON.stringify(payload);
    const results = await Promise.all(devices.map((device) => this.deliver(device, push, body)));
    const sent = results.filter((r) => r === 200).length;
    this.log("push", { machine, type: push.push_type, collapse: push.collapse_id ?? "", session: push.session ?? "", sent, devices: devices.length, statuses: results });
    return { sent, devices: devices.length, badge: total };
  }

  private async deliver(device: Row, push: Push, body: string): Promise<number> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const headers: Record<string, string> = {
        authorization: `bearer ${await this.jwt(attempt > 0 && this.expired)}`,
        "apns-topic": this.topic,
        "apns-push-type": push.push_type,
        "apns-priority": String(push.priority ?? (push.push_type === "alert" ? "10" : "5")),
        "content-type": "application/json",
      };
      if (push.collapse_id) headers["apns-collapse-id"] = trimCollapse(push.collapse_id);
      let status = 0;
      let reason = "";
      try {
        const response = await this.post(`${HOSTS[device.env] ?? HOSTS.production}/3/device/${encodeURIComponent(device.token)}`, { method: "POST", headers, body });
        status = response.status;
        if (status !== 200) reason = String(((await response.json().catch(() => ({}))) as Row).reason ?? "");
        else await response.body?.cancel();
      } catch (error) {
        reason = String((error as Error).message ?? error);
      }
      if (status === 200) return 200;
      if (status === 410 || (status === 400 && INVALID.has(reason))) {
        this.log("push_invalid_token", { device: device.id, status, reason });
        this.forget(device.id);
        return status;
      }
      if (status === 403 && (reason === "ExpiredProviderToken" || reason === "InvalidProviderToken") && !this.expired) {
        this.expired = true;
        continue;
      }
      if (status !== 0 && status < 500) {
        this.log("push_error", { device: device.id, status, reason });
        return status;
      }
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
    return 0;
  }

  private expired = false;

  /** The provider token, kept in storage so that waking from hibernation does not make a new one each time. */
  private async jwt(fresh: boolean): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const kept = this.sql.exec("SELECT token, iat FROM push_jwt WHERE id = 1").toArray()[0];
    if (kept && !fresh && now - Number(kept.iat) < JWT_SECONDS) return String(kept.token);
    const key: ApnsKey = JSON.parse(this.secret!);
    const token = await signJwt(key, now);
    this.sql.exec("INSERT OR REPLACE INTO push_jwt (id, token, iat) VALUES (1, ?, ?)", token, now);
    this.expired = false;
    return token;
  }
}

function trimCollapse(id: string): string {
  const bytes = new TextEncoder().encode(id);
  return bytes.length <= 64 ? id : new TextDecoder().decode(bytes.subarray(0, 64)).replace(/�+$/, "");
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** An ES256 provider token. WebCrypto's ECDSA signature is already r||s, as JWS wants. */
export async function signJwt(key: ApnsKey, iat: number): Promise<string> {
  const pem = key.key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const text = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const input = `${text({ alg: "ES256", kid: key.key_id })}.${text({ iss: key.team_id, iat })}`;
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, cryptoKey, new TextEncoder().encode(input)));
  return `${input}.${b64url(signature)}`;
}
