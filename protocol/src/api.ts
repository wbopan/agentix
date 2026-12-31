// Request bodies of the app's API (`/v1/...`, answered by the hub or tunneled to a runner) and of the runners' uplink
// (`/sync/...`). Fields the hub does not read stay loose: the runner validates what it owns.

import { z } from "zod";

/** Optional fields also take `null`: clients that build bodies from dictionaries send it for "not set". */
const flag = z.boolean().nullish();

/** `POST /v1/pins/reorder`: the new order of `host`'s children (`toplevel` or a top-level agent). */
export const PinsReorder = z.object({ host: z.unknown().nullish(), order: z.array(z.unknown()).nullish() });

/** `POST /v1/sessions/<id>/engine`: another account or engine for a conversation. */
export const SessionEngine = z.looseObject({ engine: z.string().nullish(), model: z.string().nullish(), lazy: flag });

/** `POST /v1/sessions/<id>/recycle`: start a fresh lean conversation, optionally with a first message. */
export const SessionRecycle = z.looseObject({
  text: z.string().nullish(),
  device: z.string().nullish(),
  client_msg_id: z.string().trim().min(1).max(128).nullish(),
});

/** `POST /v1/sessions/<id>/archive`: archive or reopen without restoring cleared work. */
export const SessionArchive = z.object({ archived: z.boolean() });
/** Older clients request archive via kill with unpin. Plain kill preserves the pin. */
export const SessionKill = z.looseObject({ unpin: flag });

/** `POST /v1/sessions/<id>/organize`: pin, fold, rename or restyle a conversation. */
export const SessionOrganize = z.looseObject({
  pin: z.string().nullable().optional(),
  pin_order: z.number().nullish(),
  /** Pin it where its creator is (the app's Pin). */
  pin_default: flag,
  pin_folded: flag,
  title: z.string().nullish(),
  shape: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
});
export type SessionOrganize = z.infer<typeof SessionOrganize>;

/** Strip line wraps before checking the alphabet and padding, including for empty files. */
export const SessionAttachments = z.array(z.looseObject({
  name: z.string().nullish(),
  mime: z.string().nullish(),
  data: z.string().transform(value => value.replace(/\s+/g, "")).refine(
    value => value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value),
    "invalid base64 attachment data",
  ),
}));

/** `POST /v1/sessions/<id>/messages`: the person's message (`by` set: one from the board or a runner). */
export const SessionMessage = z.looseObject({
  text: z.string().nullish(),
  agent: z.string().nullish(),
  invert: flag,
  attachments: SessionAttachments.nullish(),
  by: z.string().nullable().optional(),
  device: z.string().nullish(),
  /** The client follows `recycled_to` (also the X-Agentix-Recycle: 1 header). */
  supports_recycle: flag,
  /** Filled by the hub: the `channel#n` the message was recorded as. */
  message_id: z.string().nullish(),
  /** Client-generated idempotency key (UUID) reused across retries of one logical send. */
  client_msg_id: z.string().trim().min(1).max(128).nullish(),
});
export type SessionMessage = z.infer<typeof SessionMessage>;

/** Runner-only `POST /v1/sessions`: a new conversation (`agent` set: one the board starts for an agent). */
export const SessionCreate = SessionMessage.extend({
  engine: z.string().nullish(),
  model: z.string().nullish(),
  cwd: z.string().nullish(),
  title: z.string().nullish(),
  repo: z.string().nullish(),
  recycle_from: z.string().nullish(),
});

export const TextBody = z.object({ text: z.string() });
export const JsonObject = z.record(z.string(), z.unknown());

/** `GET/POST /v1/control`: one setting changed. */
export const ControlChange = z.looseObject({ key: z.string().nullish(), value: z.unknown().nullish() });

/** `PUT /v1/configs/<name>` and `POST /v1/configs/import`. */
export const ConfigPut = z.looseObject({ body: z.unknown().nullish(), version: z.number().nullish() });
export const ConfigImport = z.looseObject({ configs: z.record(z.string(), z.unknown()).nullish() });

/** `POST /v1/devices/push`: a device's APNs token. */
export const PushDevice = z.looseObject({ device_id: z.string().nullish(), token: z.string().nullish(), platform: z.string().nullish(), env: z.string().nullish() });

/** A shared file as runners send it: the hash of its bytes, the bytes in base64, whether it is executable. */
export const SharedFile = z.object({ hash: z.string(), body: z.string(), exec: z.boolean() });
export type SharedFile = z.infer<typeof SharedFile>;

/** `POST /sync/shared`: read some shared files (`get`) or write and delete some (`put`, `gone`). */
export const SyncShared = z.looseObject({
  get: z.array(z.string()).nullish(),
  put: z.record(z.string(), SharedFile).nullish(),
  gone: z.array(z.string()).nullish(),
});
export type SyncShared = z.infer<typeof SyncShared>;

/** `POST /sync/push`: a notification a runner hands over for the devices. */
export const SyncPush = z.looseObject({
  push_type: z.enum(["alert", "background"]),
  priority: z.string().nullish(),
  collapse_id: z.string().nullable().optional(),
  payload: z.record(z.string(), z.unknown()).nullish(),
  /** The conversation an alert is about (null when the runner has none), which decides whether it may notify. */
  session: z.string().nullish(),
  message_id: z.string().optional(),
  badge: z.number().nullable().optional(),
});
export type SyncPush = z.infer<typeof SyncPush>;

/** `POST /sync/session`: a run of one conversation's items for the hub's mirror (`first` replaces what it had,
 *  `stamp` is set with the last run so a conversation cut short is pushed again). */
export const SyncSession = z.looseObject({
  machine: z.string(),
  id: z.string(),
  summary: z.record(z.string(), z.unknown()),
  detail: z.record(z.string(), z.unknown()),
  stamp: z.string(),
  first: z.boolean(),
  upload_id: z.string().min(1).optional(),
  batch: z.int().nonnegative().optional(),
  base_version: z.int().nonnegative().optional(),
  items: z.array(z.looseObject({ id: z.union([z.string().regex(/\S/), z.int()]) })),
  removed_ids: z.array(z.string().regex(/\S/)).optional(),
}).refine(p => (p.upload_id === undefined && p.batch === undefined && p.base_version === undefined) ||
  (p.upload_id !== undefined && p.batch !== undefined && p.base_version !== undefined && (!p.first || p.batch === 0)),
  "upload_id, base_version and batch must occur together, with first only on batch zero")
  .refine(p => !p.removed_ids?.length || (Boolean(p.stamp) && !p.first),
    "removed_ids requires an incremental final batch (first=false with non-empty stamp)");
export type SyncSession = z.infer<typeof SyncSession>;

/** Trigger management. Public status is projected through Routine and Webhook. */
export const TriggerCommand = z.strictObject({
  action: z.enum(["list", "create", "update", "pause", "resume", "delete", "run", "rotate"]),
  id: z.string().min(1).optional(),
  agent: z.string().trim().min(1).optional(),
  text: z.string().trim().min(1).max(16000).optional(),
  cron: z.string().trim().min(1).max(256).optional(),
  at: z.union([z.iso.datetime({ offset: true }), z.int().positive()]).optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  enabled: z.boolean().optional(),
});
