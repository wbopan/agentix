// The board's tables, created on first use, and the columns added to them since.

import { person } from "../text";
import type { Sql } from "./base";

const CITATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS post_citations (ref TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (ref, seq)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS post_citations_seq ON post_citations (seq);
`;

const CI_SCHEMA = `
CREATE TABLE IF NOT EXISTS ci_watches (
  agent TEXT NOT NULL, repo TEXT NOT NULL, target TEXT NOT NULL, sha TEXT NOT NULL,
  event TEXT NOT NULL, ids TEXT NOT NULL, pending TEXT NOT NULL, failure_only INTEGER NOT NULL, expires INTEGER NOT NULL,
  PRIMARY KEY (agent, repo, target));
CREATE TABLE IF NOT EXISTS memory_receipts (id TEXT PRIMARY KEY, receipt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ci_receipts (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ci_receipts_expiry ON ci_receipts (expires);
`;

// Defer references to messages until commit.
const FEATURE_SCHEMA = `
CREATE TABLE IF NOT EXISTS manual_unread (session TEXT PRIMARY KEY, marked_at INTEGER NOT NULL, revision TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS draft_receipts (id TEXT PRIMARY KEY, status TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS draft_delivery (
  id TEXT PRIMARY KEY REFERENCES draft_receipts(id) ON DELETE CASCADE,
  message_ref TEXT NOT NULL, subject TEXT,
  status TEXT NOT NULL DEFAULT 'sending' CHECK(status IN ('sending','sent','failed')));
CREATE TABLE IF NOT EXISTS decisions (
  message_id TEXT NOT NULL PRIMARY KEY REFERENCES user_messages(id) DEFERRABLE INITIALLY DEFERRED,
  owner TEXT NOT NULL REFERENCES agents(name),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','answered_tap','answered_text','closed_by_agent','withdrawn','revised')),
  chose INTEGER CHECK(chose IS NULL OR (typeof(chose)='integer' AND chose BETWEEN 0 AND 3)),
  see_more TEXT, allow_custom_reply INTEGER CHECK(allow_custom_reply IN (0,1)),
  answer_message_id TEXT, revised_by TEXT REFERENCES user_messages(id) DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX IF NOT EXISTS decisions_owner ON decisions(owner,status);
CREATE TABLE IF NOT EXISTS decision_projections (
  message_id TEXT NOT NULL REFERENCES user_messages(id) DEFERRABLE INITIALLY DEFERRED,
  decision_id TEXT NOT NULL REFERENCES decisions(message_id) DEFERRABLE INITIALLY DEFERRED,
  position INTEGER NOT NULL, PRIMARY KEY(message_id,decision_id), UNIQUE(message_id,position)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS projections_source ON decision_projections(decision_id);
CREATE TABLE IF NOT EXISTS routines (
  id TEXT NOT NULL PRIMARY KEY, agent TEXT NOT NULL REFERENCES agents(name), text TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '', cron TEXT, at INTEGER, timezone TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK(consecutive_failures >= 0),
  last_run_at INTEGER, last_status TEXT, next_run_at INTEGER,
  CHECK((cron IS NULL) <> (at IS NULL)), CHECK(length(trim(cron)) > 0));
CREATE INDEX IF NOT EXISTS routines_agent ON routines(agent);
CREATE INDEX IF NOT EXISTS routines_due ON routines(next_run_at) WHERE enabled=1;
CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT NOT NULL PRIMARY KEY, agent TEXT NOT NULL REFERENCES agents(name),
  title TEXT NOT NULL DEFAULT '', token TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(32)))),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  last_event_id TEXT, last_received_at INTEGER, window_start INTEGER,
  window_count INTEGER NOT NULL DEFAULT 0 CHECK(window_count >= 0));
CREATE TABLE IF NOT EXISTS webhook_receipts (
  hook TEXT NOT NULL, digest TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(hook,digest));
CREATE INDEX IF NOT EXISTS webhook_expiry ON webhook_receipts(expires);
CREATE INDEX IF NOT EXISTS webhooks_agent ON webhooks(agent);
`;

// Derived from messages, posts and conversation history, including archived sessions.
// Queries shorter than three code points need a separate lookup in the search handler.
const SEARCH_SCHEMA = `CREATE VIRTUAL TABLE IF NOT EXISTS conversation_fts USING fts5(
  body, source UNINDEXED, source_id UNINDEXED, session UNINDEXED, agent UNINDEXED,
  channel UNINDEXED, sender UNINDEXED, ts UNINDEXED, tokenize='trigram')`;

// A manual run may span a one-shot deadline. Leave that deadline intact and
// re-arm it on completion instead of spinning on a past-due alarm.
export const SCHEDULED = "enabled=1 AND next_run_at IS NOT NULL AND (at IS NULL OR last_status IS NOT 'pending')";

// The Node host restores the same deadlines the board uses. Receipts are
// passively pruned, and must never schedule a wake of their own.
export const ALARM_TIMES = `SELECT next_run_at AS at FROM routines WHERE ${SCHEDULED}
  UNION ALL SELECT at FROM later UNION ALL SELECT expires FROM ci_watches
  UNION ALL SELECT retry_at FROM agents WHERE retry_at > 0
  UNION ALL SELECT holding_due FROM agents WHERE holding_due > 0`;

// An agent's `name` column is its id: unique, what `to` and every tool's `agent` argument use. `display_name` is
// what the app calls it (the id when empty), `brief_title` one line on what it is doing, shown under the name.
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  name TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, channel TEXT NOT NULL,
  machine TEXT NOT NULL, cwd TEXT NOT NULL, engine TEXT NOT NULL, model TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '', brief_title TEXT NOT NULL DEFAULT '', session_id TEXT, working INTEGER NOT NULL DEFAULT 0, turn INTEGER NOT NULL DEFAULT 0,
  delivered INTEGER NOT NULL, last_post INTEGER,
  created INTEGER NOT NULL, spawned_by TEXT,
  look TEXT NOT NULL DEFAULT '{}',
  pending_chat TEXT NOT NULL DEFAULT '[]',
  taken TEXT, stopped_at INTEGER NOT NULL DEFAULT 0, resumes TEXT NOT NULL DEFAULT '[]',
  chat_step INTEGER NOT NULL DEFAULT 0, repo TEXT NOT NULL DEFAULT '',
  retries INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
  compact_at INTEGER NOT NULL DEFAULT 500000,
  archived_at INTEGER NOT NULL DEFAULT 0,
  pin TEXT NOT NULL DEFAULT 'none',
  pin_order REAL NOT NULL DEFAULT 0,
  pin_folded INTEGER NOT NULL DEFAULT 0,
  turn_targets TEXT NOT NULL DEFAULT '[]',
  last_error TEXT NOT NULL DEFAULT '',
  turn_outcome TEXT NOT NULL DEFAULT 'idle',
  turn_nudge_count INTEGER NOT NULL DEFAULT 0,
  turn_last_send_err TEXT NOT NULL DEFAULT '',
  turn_source TEXT NOT NULL DEFAULT '',
  turn_message_id TEXT NOT NULL DEFAULT '',
  holding_due INTEGER NOT NULL DEFAULT 0,
  holding_max INTEGER NOT NULL DEFAULT 0,
  closed_turn INTEGER NOT NULL DEFAULT 0,
  closed_at INTEGER,
  messaging_active INTEGER NOT NULL DEFAULT 1,
  context_used INTEGER NOT NULL DEFAULT 0,
  last_idle_at INTEGER NOT NULL DEFAULT 0,
  local_busy INTEGER NOT NULL DEFAULT 0,
  recycle_pending TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS agents_pin ON agents (pin, pin_order);
CREATE TABLE IF NOT EXISTS user_messages (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  agent TEXT NOT NULL,
  channel TEXT NOT NULL,
  head_id TEXT NOT NULL DEFAULT '',
  seq_in_batch INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL,
  referenced_agent_ids TEXT NOT NULL DEFAULT '[]',
  suggested_replies TEXT NOT NULL DEFAULT '[]',
  attached_outputs TEXT NOT NULL DEFAULT '[]',
  card TEXT NOT NULL DEFAULT '',
  card_design TEXT NOT NULL DEFAULT '',
  widget TEXT NOT NULL DEFAULT '',
  last_message INTEGER NOT NULL DEFAULT 0,
  notify INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS user_messages_agent ON user_messages (agent, seq);
CREATE INDEX IF NOT EXISTS user_messages_seq ON user_messages (seq);
CREATE TABLE IF NOT EXISTS app_state (key TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS posts (seq INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, sender TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, cite TEXT NOT NULL DEFAULT '', cite_ref TEXT NOT NULL DEFAULT '', cite_items TEXT NOT NULL DEFAULT '', ts INTEGER NOT NULL, silent INTEGER NOT NULL DEFAULT 0, channel_only INTEGER NOT NULL DEFAULT 0, chat_batch INTEGER NOT NULL DEFAULT 0, decision_id TEXT);
CREATE INDEX IF NOT EXISTS posts_channel ON posts (channel, n);
CREATE INDEX IF NOT EXISTS posts_sender ON posts (sender);
-- Peer co-participation needs only these columns and the implicit seq (rowid).
CREATE INDEX IF NOT EXISTS posts_peers ON posts (channel, sender, ts);
CREATE TABLE IF NOT EXISTS mentions (name TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (name, seq)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS mentions_seq ON mentions (seq, name);
CREATE TABLE IF NOT EXISTS subscriptions (agent TEXT NOT NULL, channel TEXT NOT NULL, sender TEXT NOT NULL DEFAULT '', since INTEGER NOT NULL, chat_after INTEGER NOT NULL DEFAULT 0, chat_since INTEGER NOT NULL DEFAULT 0, chat_only INTEGER NOT NULL DEFAULT 0, spawn_user INTEGER NOT NULL DEFAULT 0, once INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, wakes TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (agent, channel, sender)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS subscriptions_channel ON subscriptions (channel, sender);
CREATE TABLE IF NOT EXISTS steps (agent TEXT NOT NULL, step INTEGER NOT NULL, role TEXT NOT NULL, tool TEXT, text TEXT NOT NULL, ts INTEGER NOT NULL, key TEXT, tool_io TEXT, turn_start INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (agent, step)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS steps_key ON steps (agent, key) WHERE key IS NOT NULL;
CREATE TABLE IF NOT EXISTS inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, text TEXT NOT NULL,
  message_id TEXT NOT NULL DEFAULT '', ts INTEGER NOT NULL, private_wake INTEGER NOT NULL DEFAULT 0,
  trigger_id TEXT NOT NULL DEFAULT '', resume TEXT);
CREATE TABLE IF NOT EXISTS seen (agent TEXT NOT NULL, channel TEXT NOT NULL, PRIMARY KEY (agent, channel)) WITHOUT ROWID;
-- Posts written for later (the post tool's at), sent by due() when their time comes.
CREATE TABLE IF NOT EXISTS later (id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, channel TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL, recipients TEXT NOT NULL, at INTEGER NOT NULL, replace_key TEXT, private_wake INTEGER NOT NULL DEFAULT 0);
-- Conversations an agent left by moving, and the agent they belonged to. The row maps a retired conversation id
-- back to the agent that wrote it (app-bugs#114) and prevents late calls from re-adopting retired sessions.
CREATE TABLE IF NOT EXISTS retired (session TEXT PRIMARY KEY, machine TEXT NOT NULL, at INTEGER NOT NULL, agent TEXT);
CREATE TABLE IF NOT EXISTS machines (name TEXT PRIMARY KEY, home TEXT NOT NULL, engines TEXT NOT NULL, seen INTEGER NOT NULL, is_default INTEGER NOT NULL DEFAULT 0, caps TEXT NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  component TEXT NOT NULL,
  summary TEXT NOT NULL,
  norm_key TEXT NOT NULL UNIQUE,
  details TEXT NOT NULL DEFAULT '',
  reporter TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  post_seq INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS client_sends (
  id TEXT PRIMARY KEY,
  session TEXT NOT NULL,
  fingerprint TEXT NOT NULL DEFAULT '',
  status INTEGER NOT NULL,
  body TEXT NOT NULL,
  ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS client_sends_ts ON client_sends (ts);
${CI_SCHEMA}
${CITATION_SCHEMA}
${FEATURE_SCHEMA}
`;


/** Idempotent column migrations for SQLite boards upgrading to explicit messaging. */
export function migrate(sql: Sql, now = Date.now()): void {
  sql.exec(CI_SCHEMA);
  sql.exec(FEATURE_SCHEMA);
  sql.exec(SEARCH_SCHEMA);
  const addCol = (table: string, col: string, def: string) => {
    try {
      sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
      return true;
    } catch (e) {
      if (!/duplicate column/i.test(String(e))) throw e;
      return false;
    }
  };
  addCol("agents", "last_error", "TEXT NOT NULL DEFAULT ''");
  addCol("agents", "turn_outcome", "TEXT NOT NULL DEFAULT 'idle'");
  addCol("agents", "turn_nudge_count", "INTEGER NOT NULL DEFAULT 0");
  addCol("agents", "turn_last_send_err", "TEXT NOT NULL DEFAULT ''");
  addCol("agents", "turn_message_id", "TEXT NOT NULL DEFAULT ''");
  addCol("agents", "turn_source", "TEXT NOT NULL DEFAULT ''");
  addCol("agents", "holding_due", "INTEGER NOT NULL DEFAULT 0");
  addCol("agents", "holding_max", "INTEGER NOT NULL DEFAULT 0");
  addCol("agents", "closed_turn", "INTEGER NOT NULL DEFAULT 0");
  addCol("agents", "closed_at", "INTEGER");
  addCol("agents", "messaging_active", "INTEGER NOT NULL DEFAULT 0");
  addCol("agents", "context_used", "INTEGER NOT NULL DEFAULT 0");
  addCol("agents", "last_idle_at", "INTEGER NOT NULL DEFAULT 0");
  addCol("agents", "local_busy", "INTEGER NOT NULL DEFAULT 0");
  addCol("agents", "recycle_pending", "TEXT NOT NULL DEFAULT ''");
  addCol("machines", "caps", "TEXT NOT NULL DEFAULT '{}'");
  addCol("user_messages", "widget", "TEXT NOT NULL DEFAULT ''");
  addCol("posts", "decision_id", "TEXT");
  addCol("posts", "cite_items", "TEXT NOT NULL DEFAULT ''");
  // Index historical structured citations, including any written during a rollback.
  // Free-form legacy quotes and peer-authored context cannot grant forwarding rights.
  sql.exec(CITATION_SCHEMA);
  // Older databases only gain cite_items above. Keep ordinary posts out of the startup scan.
  sql.exec("CREATE INDEX IF NOT EXISTS posts_cited ON posts (seq) WHERE cite != '' AND cite_items != ''");
  sql.exec(`INSERT OR IGNORE INTO post_citations (ref, seq)
    SELECT item.value ->> '$.ref', p.seq FROM posts p
    CROSS JOIN json_each(CASE WHEN json_valid(p.cite_items) THEN p.cite_items ELSE '[]' END) item
    WHERE p.seq > coalesce((SELECT max(seq) FROM post_citations), 0)
      AND p.cite != '' AND p.cite_items != '' AND item.type = 'object' AND item.value ->> '$.from' = ?
      AND item.value ->> '$.text' != '' AND item.value ->> '$.ref' != ''`, person.id);
  addCol("posts", "silent", "INTEGER NOT NULL DEFAULT 0");
  addCol("posts", "channel_only", "INTEGER NOT NULL DEFAULT 0");
  // chat_batch is zero for ordinary posts, -1 while a reply is open and positive in release order.
  addCol("posts", "chat_batch", "INTEGER NOT NULL DEFAULT 0");
  addCol("subscriptions", "chat_after", "INTEGER NOT NULL DEFAULT 0");
  addCol("subscriptions", "chat_only", "INTEGER NOT NULL DEFAULT 0");
  addCol("subscriptions", "chat_since", "INTEGER NOT NULL DEFAULT 0");
  // Ordinary subscriptions seek by channel, sender or both, then by seq (the implicit rowid suffix).
  sql.exec("CREATE INDEX IF NOT EXISTS posts_due_channel ON posts (channel) WHERE silent = 0 AND chat_batch = 0");
  sql.exec("CREATE INDEX IF NOT EXISTS posts_due_sender ON posts (sender) WHERE silent = 0 AND chat_batch = 0");
  sql.exec("CREATE INDEX IF NOT EXISTS posts_due_pair ON posts (channel, sender) WHERE silent = 0 AND chat_batch = 0");
  sql.exec("CREATE INDEX IF NOT EXISTS posts_chat_batch ON posts (chat_batch, seq) WHERE chat_batch > 0");
  sql.exec("CREATE INDEX IF NOT EXISTS posts_chat_sender ON posts (sender, chat_batch) WHERE chat_batch > 0");
  sql.exec("CREATE INDEX IF NOT EXISTS posts_chat_channel ON posts (channel, chat_batch) WHERE chat_batch > 0");
  sql.exec("CREATE INDEX IF NOT EXISTS posts_chat_pair ON posts (channel, sender, chat_batch) WHERE chat_batch > 0");
  sql.exec("CREATE INDEX IF NOT EXISTS posts_pending ON posts (sender) WHERE chat_batch = -1");
  addCol("steps", "tool_io", "TEXT");
  addCol("steps", "turn_start", "INTEGER NOT NULL DEFAULT 1");
  addCol("later", "replace_key", "TEXT");
  addCol("later", "private_wake", "INTEGER NOT NULL DEFAULT 0");
  sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS later_key ON later (sender, replace_key)");
  addCol("routines", "title", "TEXT NOT NULL DEFAULT ''");
  addCol("webhooks", "title", "TEXT NOT NULL DEFAULT ''");
  addCol("webhooks", "last_status", "TEXT");
  addCol("inbox", "trigger_id", "TEXT NOT NULL DEFAULT ''");
  addCol("inbox", "resume", "TEXT");
  addCol("inbox", "private_wake", "INTEGER NOT NULL DEFAULT 0");
  addCol("inbox", "message_id", "TEXT NOT NULL DEFAULT ''");
  sql.exec("CREATE INDEX IF NOT EXISTS user_messages_seq ON user_messages (seq)");
  sql.exec("CREATE INDEX IF NOT EXISTS mentions_seq ON mentions (seq, name)");
  sql.exec(`CREATE TABLE IF NOT EXISTS issues (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    component TEXT NOT NULL,
    summary TEXT NOT NULL,
    norm_key TEXT NOT NULL UNIQUE,
    details TEXT NOT NULL DEFAULT '',
    reporter TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 1,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    post_seq INTEGER NOT NULL DEFAULT 0)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS client_sends (
    id TEXT PRIMARY KEY,
    session TEXT NOT NULL,
    fingerprint TEXT NOT NULL DEFAULT '',
    status INTEGER NOT NULL,
    body TEXT NOT NULL,
    ts INTEGER NOT NULL)`);
  // The column itself is the one-shot marker. Steps and posts store milliseconds,
  // unlike the derived last_work field in the client API (seconds).
  if (addCol("agents", "archived_at", "INTEGER NOT NULL DEFAULT 0")) {
    sql.exec(`UPDATE agents SET archived_at = coalesce(nullif((
        SELECT ts FROM steps WHERE agent = agents.name AND role IN ('assistant','tool')
        ORDER BY step DESC LIMIT 1), 0), nullif(created, 0), ?),
        delivered = coalesce((SELECT max(seq) FROM posts), 0)
      WHERE pin = 'none' AND working = 0 AND local_busy = 0 AND retry_at = 0
        AND holding_due = 0 AND recycle_pending = '' AND taken IS NULL
        AND max(created, last_idle_at, stopped_at,
          coalesce((SELECT ts FROM steps WHERE agent = agents.name ORDER BY step DESC LIMIT 1), 0),
          coalesce((SELECT ts FROM posts WHERE seq = agents.last_post), 0),
          coalesce((SELECT max(ts) FROM mentions JOIN posts USING(seq) WHERE mentions.name = agents.name), 0),
          coalesce((SELECT max(created_at) FROM user_messages WHERE agent = agents.name), 0)) < ?
        AND NOT EXISTS (SELECT 1 FROM inbox WHERE agent = agents.name)
        AND NOT EXISTS (SELECT 1 FROM subscriptions WHERE agent = agents.name AND chat_only = 0)
        AND NOT EXISTS (SELECT 1 FROM later WHERE sender = agents.name
          OR EXISTS (SELECT 1 FROM json_each(later.recipients)
            WHERE lower(trim(ltrim(trim(value), '@'))) IN
              (lower(agents.name), nullif(lower(agents.display_name), ''), lower(agents.session_id))))
        AND NOT EXISTS (SELECT 1 FROM ci_watches WHERE agent = agents.name AND expires > ?)`,
      now, now - 86400_000, now);
    sql.exec("DELETE FROM subscriptions WHERE agent IN (SELECT name FROM agents WHERE archived_at > 0)");
  }
  addCol("agents", "spawned_by", "TEXT");
  addCol("agents", "pending_chat", "TEXT NOT NULL DEFAULT '[]'");
  if (addCol("subscriptions", "spawn_user", "INTEGER NOT NULL DEFAULT 0")) {
    // Spawn inserted the user follow between child creation and its chat-only
    // follow, both at the same channel head. If the breaker removed the latter,
    // the child's first mention (its brief) still bounds the insertion window.
    sql.exec(`UPDATE subscriptions AS u SET spawn_user = 1
      WHERE u.sender = ? AND u.once = 0 AND EXISTS (
        SELECT 1 FROM agents a
        WHERE a.spawned_by = u.agent AND a.channel = u.channel AND a.created <= u.created
          AND (EXISTS (SELECT 1 FROM subscriptions s WHERE s.agent = u.agent AND s.channel = u.channel
            AND s.sender = a.name AND s.chat_only = 1 AND s.created >= u.created AND s.chat_after = u.chat_after)
          OR EXISTS (SELECT 1 FROM posts p
            WHERE p.seq = (SELECT min(seq) FROM mentions WHERE name = a.name)
              AND p.sender = u.agent AND p.channel = u.channel AND p.ts >= u.created
              AND u.chat_after = coalesce((SELECT seq FROM posts WHERE channel = p.channel AND n = p.n - 1), 0))))`, person.id);
    sql.exec("DELETE FROM subscriptions WHERE sender IN (SELECT name FROM agents WHERE archived_at > 0)");
    sql.exec(`DELETE FROM subscriptions WHERE spawn_user = 1 AND channel NOT IN (
      SELECT coalesce(nullif(channel, ''), name) FROM agents WHERE archived_at = 0)`);
  }
  addCol("client_sends", "fingerprint", "TEXT NOT NULL DEFAULT ''");
  sql.exec("CREATE INDEX IF NOT EXISTS client_sends_ts ON client_sends (ts)");
  sql.exec("CREATE INDEX IF NOT EXISTS agents_spawned_by ON agents (spawned_by)");
}
