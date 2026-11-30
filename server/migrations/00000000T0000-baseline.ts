import type { DatabaseSync } from "node:sqlite";

// The schema as it stood before migrations, and every upgrade any earlier database needs to reach it. A database
// from before this migration may be any earlier shape, so this one probes columns and tables before changing them;
// later migrations know exactly what came before and don't. PRAGMA user_version 1 to 5 marked the one-off backfills
// below before migrations were recorded by name.
//
// Every default and backfill rule below is a copy of the app's value on main at commit 186d8aa, not an import, so changing
// the app later never changes what this migration writes. A new default needs a new migration.
const now = () => new Date().toISOString();
const defaultStaleReviewDays = 3;
const defaultChatModel = { model: "openai/gpt-6.1-sol", thinking: "low" };
const repoIcons = ["juniper", "cypress", "cedar", "black_pine", "douglas_fir", "fir", "larch", "scots_pine", "spruce", "yew", "arnica", "buckhorn_plantain", "chamomile", "dandelion", "stinging_nettle", "valerian"];
// Icons boards used before, oldest first: the pastries, then Topiary's expressions. Their images stay in public/icons for links in old PR comments.
const retiredRepoIcons = ["sprinkle_donut", "baguette", "bread_loaf", "cake_slice", "cherry_pie", "choc_cookie", "cinnamon_roll", "croissant", "cupcake", "fried_egg", "green_teapot", "hot_coffee", "iced_latte", "jam_jar", "milk_bottle", "wheat_bundle", "topiary_smile", "topiary_calm", "topiary_surprised", "topiary_stern", "topiary_smirk", "topiary_huh", "topiary_worried", "topiary_wry", "topiary_gasp"];
const defaultRunTimeoutMinutes = 60;

/** The source an idempotency key's prefix implies, as server/board.ts `sourceFromKey` read it. */
function sourceFromKey(key: string | null): string | null {
  const prefix = key?.match(/^(hermes|plan|follow-up|sentinel|request):/)?.[1];
  return prefix === "request" ? "pr-comment" : prefix ?? null;
}

/** The kind of provider failure a run's error names, as server/provider-failure.ts `classifyProviderFailure` read it. */
function classifyProviderFailure(text: string): string {
  if (!text) return "unknown";
  const match = text.match(/^\s*(\d{3})\b|\(HTTP (\d{3})\)|\((\d{3})\)|\bstatus[ :=]+(\d{3})\b/);
  const status = (match && Number(match[1] ?? match[2] ?? match[3] ?? match[4])) || null;
  const transient = new RegExp([
    "overloaded", "server_busy", "servers are currently busy", "high demand", "at capacity",
    "service.?(?:is.?)?(?:temporarily.?)?unavailable", "server.?error", "internal.?error", "provider.?returned.?(?:an.?)?error",
    "upstream.?(?:request.?failed|connect|timeout)", "unable to forward upstream", "upstream_stream_read_error",
    "network.?error", "connection.?(?:error|refused|lost|closed|reset)", "other side closed", "fetch failed", "getaddrinfo",
    "(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND)(?![a-z0-9_])",
    "socket hang up", "socket connection was closed", "reset before headers", "timed? ?out", "terminated",
    "websocket.?(?:closed|error)", "stream was interrupted", "ended without", "stream ended before", "stream disconnected",
    "cut short", "pending stream has been canceled", "tunnel destination",
  ].join("|"), "i");
  if (/reverse engineering or duplicating model outputs/i.test(text)) return "output-blocked";
  if (status === 402 || /credit balance|billing|payment required|insufficient[_ ](quota|funds)|exceeded your current quota/i.test(text)) return "billing";
  if (status === 401 || status === 403 || /authentication_error|permission_error|invalid[ _-]?(x-)?api[ _-]?key|unauthorized|oauth token (has )?expired/i.test(text)) return "auth";
  if (status === 429 || /rate[_ ]limit|too many requests/i.test(text)) return "rate-limit";
  if (status !== null && status >= 500 || transient.test(text)) return "transient";
  if (status === 400 && /invalid_request_error/.test(text) && /"message":"messages\.\d+|tool_reference_unresolved|role 'system' must precede/i.test(text)) return "invalid-history";
  if (status !== null && status >= 400 || /invalid_request_error/.test(text)) return "invalid-request";
  return "unknown";
}
const usageDefinitions = "inputTokens INTEGER, outputTokens INTEGER, cacheReadTokens INTEGER, cacheWriteTokens INTEGER, cost REAL";

/**
 * Older runs kept only the transcript. Their final message is the text after the last turn summary, since Topiary
 * writes a "Turn N:" line only for turns that used tools and the final reply uses none.
 */
export function reportFromOutput(output: string): string | null {
  const marker = [...output.matchAll(/(?:^|\n)Turn \d+:[^\n]*\n(?:worktree: [^\n]*\n)?/g)].at(-1);
  if (!marker) return null;
  return output.slice(marker.index + marker[0].length).trim() || null;
}

export default function baseline(db: DatabaseSync): void {
  const version = () => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  db.exec(`CREATE TABLE migrations (name TEXT PRIMARY KEY, appliedAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, repo TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, unseen INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, cardId TEXT NOT NULL REFERENCES cards(id), attempt INTEGER NOT NULL, status TEXT NOT NULL, pid INTEGER, worktree TEXT, sessionId TEXT NOT NULL, output TEXT NOT NULL DEFAULT '', error TEXT, startedAt TEXT, finishedAt TEXT, turns INTEGER NOT NULL DEFAULT 0, turnsIncomplete INTEGER NOT NULL DEFAULT 0, startedBy TEXT NOT NULL DEFAULT 'manual', ${usageDefinitions}, UNIQUE(cardId, attempt));
    CREATE TABLE IF NOT EXISTS boards (id TEXT PRIMARY KEY, repo TEXT NOT NULL UNIQUE, archived INTEGER NOT NULL DEFAULT 0, icon TEXT NOT NULL DEFAULT 'juniper', color TEXT NOT NULL DEFAULT 'violet', remoteUrl TEXT NOT NULL DEFAULT '', autoReviewEnabled INTEGER NOT NULL DEFAULT 0, autoReviewEnabledAt TEXT, autoPickupEnabled INTEGER NOT NULL DEFAULT 0, pickupConcurrency INTEGER NOT NULL DEFAULT 2, pickupDailyLimit INTEGER NOT NULL DEFAULT 6, autoPickupResetRunRowid INTEGER NOT NULL DEFAULT 0, autoPickupEnabledAt TEXT, autoPickupError TEXT NOT NULL DEFAULT '', agentModels TEXT NOT NULL DEFAULT '{}', pickupCostBudget REAL);
    CREATE TABLE IF NOT EXISTS approvals (cardId TEXT PRIMARY KEY, runId TEXT NOT NULL, candidate TEXT NOT NULL, preparedHead TEXT, merged INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS external_integrations (cardId TEXT PRIMARY KEY REFERENCES cards(id), runId TEXT NOT NULL REFERENCES runs(id), candidate TEXT NOT NULL, mergeCommit TEXT NOT NULL, integratedAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS queued_starts (cardId TEXT PRIMARY KEY REFERENCES cards(id), queuedAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS merge_failures (cardId TEXT PRIMARY KEY, files TEXT NOT NULL, details TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS conflict_events (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, cardId TEXT NOT NULL, file TEXT NOT NULL, createdAt TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS conflict_events_window ON conflict_events(createdAt, repo, file);
    CREATE TABLE IF NOT EXISTS conflict_hotspot_dismissals (repo TEXT NOT NULL, file TEXT NOT NULL, lastEventId INTEGER NOT NULL, PRIMARY KEY(repo, file));
    CREATE TABLE IF NOT EXISTS dependent_updates (cardId TEXT PRIMARY KEY, parentId TEXT NOT NULL, deferredAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS repair_merges (cardId TEXT PRIMARY KEY, candidate TEXT NOT NULL, files TEXT NOT NULL, runId TEXT);
    CREATE TABLE IF NOT EXISTS conflict_checks (cardId TEXT PRIMARY KEY, deferredAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS auto_review_jobs (cardId TEXT NOT NULL, runId TEXT NOT NULL PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('running','needs_human','approved','merged','pull_request')), details TEXT NOT NULL DEFAULT '', fingerprint TEXT NOT NULL DEFAULT '', startedAt TEXT NOT NULL, finishedAt TEXT, ${usageDefinitions});
    CREATE TABLE IF NOT EXISTS auto_pull_requests (runId TEXT PRIMARY KEY, cardId TEXT NOT NULL, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS pr_readiness (runId TEXT PRIMARY KEY, cardId TEXT NOT NULL, data TEXT NOT NULL, updatedAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS review_comments (id TEXT PRIMARY KEY, cardId TEXT NOT NULL REFERENCES cards(id), runId TEXT NOT NULL REFERENCES runs(id), fingerprint TEXT NOT NULL, path TEXT NOT NULL, line INTEGER NOT NULL, fileLine INTEGER, kind TEXT NOT NULL CHECK(kind IN ('add','remove','context')), code TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'draft' CHECK(state IN ('draft','requested')), createdAt TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS review_comments_card ON review_comments(cardId, runId, state);
    CREATE TABLE IF NOT EXISTS discussion_messages (id TEXT PRIMARY KEY, cardId TEXT NOT NULL REFERENCES cards(id), role TEXT NOT NULL CHECK(role IN ('user','agent','error')), body TEXT NOT NULL, createdAt TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS discussion_messages_card ON discussion_messages(cardId, createdAt);
    -- Files attached to a card, or to one of its discussion messages (messageId), by the operator or by one of the card's runs (runId). The bytes live on disk; see server/attachments.ts.
    CREATE TABLE IF NOT EXISTS attachments (id TEXT PRIMARY KEY, cardId TEXT NOT NULL REFERENCES cards(id), messageId TEXT REFERENCES discussion_messages(id), name TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, createdAt TEXT NOT NULL, runId TEXT REFERENCES runs(id));
    CREATE INDEX IF NOT EXISTS attachments_card ON attachments(cardId, createdAt);
    CREATE INDEX IF NOT EXISTS cards_repo_status ON cards(repo, status);
    CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, boardId TEXT NOT NULL, title TEXT NOT NULL, topic TEXT NOT NULL DEFAULT '', createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', thinking TEXT NOT NULL DEFAULT '', unread INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS chats_board ON chats(boardId, updatedAt);
    CREATE TABLE IF NOT EXISTS chat_messages (id TEXT PRIMARY KEY, chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, role TEXT NOT NULL CHECK(role IN ('user','agent','error')), body TEXT NOT NULL, parts TEXT NOT NULL DEFAULT '[]', createdAt TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS chat_messages_chat ON chat_messages(chatId, createdAt);
    CREATE TABLE IF NOT EXISTS card_dependencies (cardId TEXT NOT NULL REFERENCES cards(id), dependsOn TEXT NOT NULL REFERENCES cards(id), PRIMARY KEY (cardId, dependsOn));
    CREATE INDEX IF NOT EXISTS card_dependencies_parent ON card_dependencies(dependsOn);
    DELETE FROM card_dependencies WHERE cardId NOT IN (SELECT id FROM cards) OR dependsOn NOT IN (SELECT id FROM cards);
    CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), confirmRunStart INTEGER NOT NULL CHECK(confirmRunStart IN (0, 1)), cardDetailsLayout TEXT NOT NULL DEFAULT 'dialog' CHECK(cardDetailsLayout IN ('dialog', 'side')), theme TEXT NOT NULL DEFAULT 'default', notifyOnReview INTEGER NOT NULL DEFAULT 0 CHECK(notifyOnReview IN (0, 1)), agentModels TEXT NOT NULL DEFAULT '{}');
    INSERT OR IGNORE INTO settings(id, confirmRunStart) VALUES (1, 0);
    CREATE TABLE IF NOT EXISTS card_events (id INTEGER PRIMARY KEY AUTOINCREMENT, cardId TEXT NOT NULL, at TEXT NOT NULL, fromStatus TEXT, toStatus TEXT, reason TEXT NOT NULL DEFAULT '');
    CREATE INDEX IF NOT EXISTS card_events_card ON card_events(cardId, id);
    CREATE TABLE IF NOT EXISTS pr_request_acks (commentId TEXT PRIMARY KEY, at TEXT NOT NULL);
    -- Keys of creates a client gave up on (see resolveIdempotencyKey): a late request under one makes no card.
    CREATE TABLE IF NOT EXISTS closed_idempotency_keys (repo TEXT NOT NULL, key TEXT NOT NULL, closedAt TEXT NOT NULL, PRIMARY KEY(repo, key));
    -- Every status change lands here, whichever code path made it. The method that made it then fills in the reason (see explain).
    CREATE TRIGGER IF NOT EXISTS card_status_events AFTER UPDATE OF status ON cards WHEN OLD.status IS NOT NEW.status BEGIN
      INSERT INTO card_events(cardId, at, fromStatus, toStatus) VALUES (NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), OLD.status, NEW.status);
    END;`);
  // Scripts may pass an idempotency key so a re-run returns the card it already created on that board.
  const cardColumns = new Set((db.prepare("PRAGMA table_info(cards)").all() as { name: string }[]).map(column => column.name));
  if (!cardColumns.has("priority")) db.exec("ALTER TABLE cards ADD COLUMN priority INTEGER NOT NULL DEFAULT 0");
  // Priorities used to be four levels (-1, 0, 1, 2); they are now numbers, so the old levels move to their shorthand values once.
  if (version() < 1) {
    db.exec("UPDATE cards SET priority = CASE priority WHEN -1 THEN -10 WHEN 1 THEN 50 WHEN 2 THEN 100 ELSE priority END; PRAGMA user_version = 1");
  }
  if (!cardColumns.has("idempotencyKey")) db.exec("ALTER TABLE cards ADD COLUMN idempotencyKey TEXT");
  // Every card was 'manual' before sources were recorded. Cards whose key prefix names their path get that source once.
  if (version() < 2) {
    const keyed = db.prepare("SELECT id, idempotencyKey FROM cards WHERE source='manual' AND idempotencyKey IS NOT NULL").all() as { id: string; idempotencyKey: string }[];
    const update = db.prepare("UPDATE cards SET source=? WHERE id=?");
    for (const row of keyed) { const source = sourceFromKey(row.idempotencyKey); if (source) update.run(source, row.id); }
    db.exec("PRAGMA user_version = 2");
  }
  // Sentinels are gone. Their job cards are archived once, so they don't land on the board; the status trigger keeps their old status in card_events.
  if (version() < 3) {
    const madeBySentinel = `idempotencyKey LIKE 'sentinel:%' OR idempotencyKey LIKE 'request:%'${cardColumns.has("sentinelId") ? " OR sentinelId IS NOT NULL" : ""}`;
    db.exec(`UPDATE cards SET status='archived', updatedAt='${now()}' WHERE status!='archived' AND (${madeBySentinel}); PRAGMA user_version = 3`);
  }
  // 1 for a card made outside the board UI (CLI, chat, agents, scripts, plans) until the operator opens the board.
  // Cards that exist before this column are not new, and a card made in the board UI never is.
  if (!cardColumns.has("unseen")) db.exec("ALTER TABLE cards ADD COLUMN unseen INTEGER NOT NULL DEFAULT 0");
  for (const column of ["prOverrideUrl TEXT", "prNumber INTEGER", "prUrl TEXT", "prState TEXT", "prChecks TEXT", "prError TEXT", "ciReworks INTEGER NOT NULL DEFAULT 0", "ciReworkSha TEXT", "prPushedRunId TEXT", "prCiPending INTEGER NOT NULL DEFAULT 0", "createdCardIds TEXT", "conflictRepairs INTEGER NOT NULL DEFAULT 0", "conflictRepairKey TEXT", "prCommentsSeen TEXT", "prClosedNumber INTEGER", "autoRetries INTEGER NOT NULL DEFAULT 0", "autoRetryAt TEXT", "prStatusComment TEXT"])
    if (!cardColumns.has(column.split(" ")[0])) db.exec(`ALTER TABLE cards ADD COLUMN ${column}`);
  if (!cardColumns.has("prPushedRunId")) {
    // Before this column, a PR was opened from the latest run unless a CI fix run came after it. When a fix run may
    // have, the card stays unknown and shows as needing you (Approve pushes the fix) rather than silently waiting.
    db.exec(`UPDATE cards SET prPushedRunId=(SELECT id FROM runs WHERE runs.cardId=cards.id ORDER BY attempt DESC LIMIT 1)
      WHERE prNumber IS NOT NULL AND prOverrideUrl IS NULL AND (ciReworks=0 OR (SELECT COUNT(*) FROM runs WHERE runs.cardId=cards.id)=1)`);
  }
  // CI failures from a card's PR, waiting to be handed to the card's next run.
  db.exec("CREATE TABLE IF NOT EXISTS ci_feedback (cardId TEXT PRIMARY KEY REFERENCES cards(id), headSha TEXT NOT NULL, failures TEXT NOT NULL, createdAt TEXT NOT NULL)");
  // 'ci' for a PR's failed checks, 'push' for a pre-push hook that refused the push, 'commit' for a commit hook that refused the commit.
  if (!(db.prepare("PRAGMA table_info(ci_feedback)").all() as { name: string }[]).some(column => column.name === "source")) db.exec("ALTER TABLE ci_feedback ADD COLUMN source TEXT NOT NULL DEFAULT 'ci'");
  // A close without merging records why ('' when skipped); every other event leaves it NULL. Closes from before the columns
  // existed count as skipped, found by the text closeReview gave them. All or nothing, and a database left with only
  // closeReason by an interrupted upgrade gets the rest.
  const eventColumns = new Set((db.prepare("PRAGMA table_info(card_events)").all() as { name: string }[]).map(column => column.name));
  if (!eventColumns.has("closeReason") || !eventColumns.has("closeNote")) {
    if (!eventColumns.has("closeReason")) db.exec("ALTER TABLE card_events ADD COLUMN closeReason TEXT");
    if (!eventColumns.has("closeNote")) db.exec("ALTER TABLE card_events ADD COLUMN closeNote TEXT NOT NULL DEFAULT ''");
    db.exec("UPDATE card_events SET closeReason='' WHERE closeReason IS NULL AND toStatus='done' AND (reason LIKE 'Closed without merging%' OR reason LIKE 'Closed from % without merging')");
  }
  // A start the run limit refused waits for a free slot (untilSlot=1) with the reason its history line gives.
  const queuedColumns = new Set((db.prepare("PRAGMA table_info(queued_starts)").all() as { name: string }[]).map(column => column.name));
  for (const column of ["untilSlot INTEGER NOT NULL DEFAULT 0", "why TEXT NOT NULL DEFAULT ''"]) if (!queuedColumns.has(column.split(" ")[0])) db.exec(`ALTER TABLE queued_starts ADD COLUMN ${column}`);
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS cards_idempotency_key ON cards(repo, idempotencyKey) WHERE idempotencyKey IS NOT NULL");
  const commentColumns = new Set((db.prepare("PRAGMA table_info(review_comments)").all() as { name: string }[]).map(column => column.name));
  const chatColumns = new Set((db.prepare("PRAGMA table_info(chats)").all() as { name: string }[]).map(column => column.name));
  if (!chatColumns.has("topic")) db.exec("ALTER TABLE chats ADD COLUMN topic TEXT NOT NULL DEFAULT ''");
  if (!chatColumns.has("unread")) db.exec("ALTER TABLE chats ADD COLUMN unread INTEGER NOT NULL DEFAULT 0");
  if (!commentColumns.has("fileLine")) db.exec("ALTER TABLE review_comments ADD COLUMN fileLine INTEGER");
  const settingsColumns = new Set((db.prepare("PRAGMA table_info(settings)").all() as { name: string }[]).map(column => column.name));
  if (!settingsColumns.has("cardDetailsLayout")) db.exec("ALTER TABLE settings ADD COLUMN cardDetailsLayout TEXT NOT NULL DEFAULT 'dialog' CHECK(cardDetailsLayout IN ('dialog', 'side'))");
  if (!settingsColumns.has("theme")) {
    db.exec("ALTER TABLE settings ADD COLUMN theme TEXT NOT NULL DEFAULT 'default'");
  } else {
    // Older theme columns carry a CHECK that rejects newer themes. Themes are
    // validated against src/themes.ts now, so rebuild the table without it.
    const schema = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='settings'").get() as { sql: string }).sql;
    if (schema.includes("CHECK(theme")) {
      db.exec(`CREATE TABLE settings_new (id INTEGER PRIMARY KEY CHECK(id=1), confirmRunStart INTEGER NOT NULL CHECK(confirmRunStart IN (0, 1)), cardDetailsLayout TEXT NOT NULL DEFAULT 'dialog' CHECK(cardDetailsLayout IN ('dialog', 'side')), theme TEXT NOT NULL DEFAULT 'default', notifyOnReview INTEGER NOT NULL DEFAULT 0 CHECK(notifyOnReview IN (0, 1)), agentModels TEXT NOT NULL DEFAULT '{}', density TEXT NOT NULL DEFAULT 'default' CHECK(density IN ('compact', 'default', 'cozy')));
        INSERT INTO settings_new SELECT id, confirmRunStart, cardDetailsLayout, CASE WHEN theme='dark' THEN 'default' ELSE theme END, ${settingsColumns.has("notifyOnReview") ? "notifyOnReview" : "0"}, ${settingsColumns.has("agentModels") ? "agentModels" : "'{}'"}, ${settingsColumns.has("density") ? "density" : "'default'"} FROM settings;
        DROP TABLE settings;
        ALTER TABLE settings_new RENAME TO settings;`);
    }
  }
  const migratedSettings = new Set((db.prepare("PRAGMA table_info(settings)").all() as { name: string }[]).map(column => column.name));
  if (!migratedSettings.has("notifyOnReview")) db.exec("ALTER TABLE settings ADD COLUMN notifyOnReview INTEGER NOT NULL DEFAULT 0 CHECK(notifyOnReview IN (0, 1))");
  if (!migratedSettings.has("agentModels")) db.exec("ALTER TABLE settings ADD COLUMN agentModels TEXT NOT NULL DEFAULT '{}'");
  if (!migratedSettings.has("showCardModels")) db.exec("ALTER TABLE settings ADD COLUMN showCardModels INTEGER NOT NULL DEFAULT 0 CHECK(showCardModels IN (0, 1))");
  // The Discord-only webhook became a general one. discordWebhookUrl stays, unused, so an older Topiary rolled back to still finds its URL.
  if (!migratedSettings.has("discordWebhookUrl")) db.exec("ALTER TABLE settings ADD COLUMN discordWebhookUrl TEXT NOT NULL DEFAULT ''");
  if (!migratedSettings.has("webhookUrl") || !migratedSettings.has("webhookFormat")) {
    if (!migratedSettings.has("webhookUrl")) db.exec("ALTER TABLE settings ADD COLUMN webhookUrl TEXT NOT NULL DEFAULT ''");
    if (!migratedSettings.has("webhookFormat")) db.exec("ALTER TABLE settings ADD COLUMN webhookFormat TEXT NOT NULL DEFAULT 'json' CHECK(webhookFormat IN ('json', 'discord'))");
    // A saved Discord URL keeps the Discord format. A webhook saved in the new setting is newer and wins.
    db.exec("UPDATE settings SET webhookUrl=discordWebhookUrl, webhookFormat='discord' WHERE discordWebhookUrl<>'' AND webhookUrl=''");
  }
  if (!migratedSettings.has("telemetryEnabled")) db.exec("ALTER TABLE settings ADD COLUMN telemetryEnabled INTEGER NOT NULL DEFAULT 0 CHECK(telemetryEnabled IN (0, 1))");
  // Agents at once across every board; 0 means automatic (see machineAgentLimit in server/repo-limits.ts).
  if (!migratedSettings.has("maxActiveAgents")) db.exec("ALTER TABLE settings ADD COLUMN maxActiveAgents INTEGER NOT NULL DEFAULT 0");
  if (!migratedSettings.has("density")) db.exec("ALTER TABLE settings ADD COLUMN density TEXT NOT NULL DEFAULT 'default' CHECK(density IN ('compact', 'default', 'cozy'))");
  const boardColumns = new Set((db.prepare("PRAGMA table_info(boards)").all() as { name: string }[]).map(column => column.name));
  if (!boardColumns.has("staleReviewDays")) db.exec(`ALTER TABLE boards ADD COLUMN staleReviewDays INTEGER NOT NULL DEFAULT ${defaultStaleReviewDays}`);
  if (!(db.prepare("PRAGMA table_info(attachments)").all() as { name: string }[]).some(column => column.name === "runId")) db.exec("ALTER TABLE attachments ADD COLUMN runId TEXT REFERENCES runs(id)");
  if (!boardColumns.has("sharedCaches")) db.exec("ALTER TABLE boards ADD COLUMN sharedCaches TEXT NOT NULL DEFAULT '[]'");
  if (!boardColumns.has("pushMainAfterMerge")) db.exec("ALTER TABLE boards ADD COLUMN pushMainAfterMerge INTEGER NOT NULL DEFAULT 0");
  if (!boardColumns.has("autoPullRequestEnabled")) db.exec("ALTER TABLE boards ADD COLUMN autoPullRequestEnabled INTEGER NOT NULL DEFAULT 0");
  if (!boardColumns.has("autoPullRequestEnabledAt")) db.exec("ALTER TABLE boards ADD COLUMN autoPullRequestEnabledAt TEXT");
  if (!boardColumns.has("archived")) db.exec("ALTER TABLE boards ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
  if (!boardColumns.has("icon")) db.exec("ALTER TABLE boards ADD COLUMN icon TEXT NOT NULL DEFAULT 'juniper'");
  // Retired icons (pastries, then Topiary's expressions): each board moves to a current icon once, spread so boards keep telling apart.
  if (version() < 5) {
    const cases = retiredRepoIcons.map((icon, index) => `WHEN '${icon}' THEN '${repoIcons[index % repoIcons.length]}'`).join(" ");
    db.exec(`UPDATE boards SET icon = CASE icon ${cases} ELSE '${repoIcons[0]}' END WHERE icon NOT IN (${repoIcons.map(icon => `'${icon}'`).join(", ")}); PRAGMA user_version = 5`);
  }
  if (!boardColumns.has("color")) db.exec("ALTER TABLE boards ADD COLUMN color TEXT NOT NULL DEFAULT 'violet'");
  if (!boardColumns.has("remoteUrl")) db.exec("ALTER TABLE boards ADD COLUMN remoteUrl TEXT NOT NULL DEFAULT ''");
  if (!boardColumns.has("autoReviewEnabled")) db.exec("ALTER TABLE boards ADD COLUMN autoReviewEnabled INTEGER NOT NULL DEFAULT 0");
  if (!boardColumns.has("autoReviewEnabledAt")) db.exec("ALTER TABLE boards ADD COLUMN autoReviewEnabledAt TEXT");
  if (!boardColumns.has("autoPickupEnabled")) db.exec("ALTER TABLE boards ADD COLUMN autoPickupEnabled INTEGER NOT NULL DEFAULT 0");
  if (!boardColumns.has("pickupConcurrency")) db.exec("ALTER TABLE boards ADD COLUMN pickupConcurrency INTEGER NOT NULL DEFAULT 2");
  if (!boardColumns.has("autoReviewConcurrency")) db.exec("ALTER TABLE boards ADD COLUMN autoReviewConcurrency INTEGER NOT NULL DEFAULT 1");
  if (!boardColumns.has("autoReviewMaxFiles")) db.exec("ALTER TABLE boards ADD COLUMN autoReviewMaxFiles INTEGER NOT NULL DEFAULT 40");
  if (!boardColumns.has("autoReviewMaxPatchChars")) db.exec("ALTER TABLE boards ADD COLUMN autoReviewMaxPatchChars INTEGER NOT NULL DEFAULT 100000");
  if (!boardColumns.has("pickupDailyLimit")) db.exec("ALTER TABLE boards ADD COLUMN pickupDailyLimit INTEGER NOT NULL DEFAULT 6");
  // Spend limits (daily starts, cost budget, review diff caps) apply only when this is on; see server/repo-limits.ts.
  if (!boardColumns.has("limitsEnabled")) db.exec("ALTER TABLE boards ADD COLUMN limitsEnabled INTEGER NOT NULL DEFAULT 0");
  // Auto-review no longer runs a verification command or merges by itself, so these settings are gone.
  for (const gone of ["verificationCommand", "autoReviewMergeLimit"]) if (boardColumns.has(gone)) db.exec(`ALTER TABLE boards DROP COLUMN ${gone}`);
  if (!boardColumns.has("autoPickupResetRunRowid")) db.exec("ALTER TABLE boards ADD COLUMN autoPickupResetRunRowid INTEGER NOT NULL DEFAULT 0");
  if (!boardColumns.has("autoPickupEnabledAt")) db.exec("ALTER TABLE boards ADD COLUMN autoPickupEnabledAt TEXT");
  if (!boardColumns.has("autoPickupError")) db.exec("ALTER TABLE boards ADD COLUMN autoPickupError TEXT NOT NULL DEFAULT ''");
  if (!boardColumns.has("pickupCostBudget")) db.exec("ALTER TABLE boards ADD COLUMN pickupCostBudget REAL");
  // The run time limit used to be a fixed 60 minutes; existing boards keep it. NULL cost limit means off.
  if (!boardColumns.has("runTimeoutMinutes")) db.exec(`ALTER TABLE boards ADD COLUMN runTimeoutMinutes INTEGER NOT NULL DEFAULT ${defaultRunTimeoutMinutes}`);
  if (!boardColumns.has("runCostLimit")) db.exec("ALTER TABLE boards ADD COLUMN runCostLimit REAL");
  // A failed automatic run no longer pauses pickup: the card waits in Failed and the rest of the board carries on.
  // Boards paused for one by an older version resume.
  db.prepare("UPDATE boards SET autoPickupEnabled=1, autoPickupEnabledAt=COALESCE(autoPickupEnabledAt, ?), autoPickupError='' WHERE autoPickupEnabled=0 AND autoPickupError IN (?, ?)")
    .run(now(), "An automatic run failed; inspect it before re-enabling pickup", "An automatic run failed; inspect and integrate its card before pickup resumes");
  if (boardColumns.has("autoPickupResumeOnResolution")) db.exec("ALTER TABLE boards DROP COLUMN autoPickupResumeOnResolution");
  if (!boardColumns.has("agentModels")) db.exec("ALTER TABLE boards ADD COLUMN agentModels TEXT NOT NULL DEFAULT '{}'");
  if (!boardColumns.has("integration")) db.exec("ALTER TABLE boards ADD COLUMN integration TEXT NOT NULL DEFAULT 'local' CHECK(integration IN ('local', 'github-pr'))");
  if (!boardColumns.has("integrationError")) db.exec("ALTER TABLE boards ADD COLUMN integrationError TEXT NOT NULL DEFAULT ''");
  // integrationWarning: a sync problem Topiary is riding out (a failed fetch it retries). integrationSyncedAt: last full sync.
  if (!boardColumns.has("integrationWarning")) db.exec("ALTER TABLE boards ADD COLUMN integrationWarning TEXT NOT NULL DEFAULT ''");
  if (!boardColumns.has("integrationSyncedAt")) db.exec("ALTER TABLE boards ADD COLUMN integrationSyncedAt TEXT");
  // integrationChosen: the operator picked the mode, so detection never changes it. githubMainProtected: NULL until checked.
  if (!boardColumns.has("integrationChosen")) db.exec("ALTER TABLE boards ADD COLUMN integrationChosen INTEGER NOT NULL DEFAULT 0");
  if (!boardColumns.has("githubMainProtected")) db.exec("ALTER TABLE boards ADD COLUMN githubMainProtected INTEGER");
  if (!boardColumns.has("integrationNote")) db.exec("ALTER TABLE boards ADD COLUMN integrationNote TEXT NOT NULL DEFAULT ''");

  // Chats made before the picker move to the cheap chat default rather than the card-run model they used to share.
  if (!chatColumns.has("model")) {
    db.exec("ALTER TABLE chats ADD COLUMN model TEXT NOT NULL DEFAULT ''");
    db.exec("ALTER TABLE chats ADD COLUMN thinking TEXT NOT NULL DEFAULT ''");
    db.prepare("UPDATE chats SET model=?, thinking=?").run(defaultChatModel.model, defaultChatModel.thinking);
  }

  const runColumns = new Set((db.prepare("PRAGMA table_info(runs)").all() as { name: string }[]).map(column => column.name));
  if (!runColumns.has("turns")) {
    db.exec("ALTER TABLE runs ADD COLUMN turns INTEGER NOT NULL DEFAULT 0");
    // Older transcripts lack event counts. Their highest visible activity marker is only an estimate.
    const update = db.prepare("UPDATE runs SET turns=? WHERE id=?");
    for (const row of db.prepare("SELECT id, output FROM runs").all() as { id: string; output: string }[]) {
      let count = 0;
      for (const match of row.output.matchAll(/(?:^|\n)Turn (\d+):/g)) count = Math.max(count, Number(match[1]));
      update.run(count, row.id);
    }
  }
  // Runs from before turn counts were recorded have only the estimate above; new runs count every turn.
  if (!runColumns.has("turnsIncomplete")) db.exec("ALTER TABLE runs ADD COLUMN turnsIncomplete INTEGER NOT NULL DEFAULT 0; UPDATE runs SET turnsIncomplete=1");
  if (!runColumns.has("startedBy")) db.exec("ALTER TABLE runs ADD COLUMN startedBy TEXT NOT NULL DEFAULT 'manual'");
  // Older runs did not record their agent; they keep an empty label rather than a guess.
  if (!runColumns.has("agent")) db.exec("ALTER TABLE runs ADD COLUMN agent TEXT NOT NULL DEFAULT ''");
  if (!runColumns.has("lastActivityAt")) db.exec("ALTER TABLE runs ADD COLUMN lastActivityAt TEXT");
  // 1 when the run was handed a PR's CI failures; its result is pushed to the PR without a manual Approve.
  if (!runColumns.has("cacheTasks")) {
    db.exec("ALTER TABLE runs ADD COLUMN cacheTasks INTEGER NOT NULL DEFAULT 0");
    db.exec("ALTER TABLE runs ADD COLUMN cacheHits INTEGER NOT NULL DEFAULT 0");
    db.exec("ALTER TABLE runs ADD COLUMN cacheSavedMs INTEGER NOT NULL DEFAULT 0");
  }
  if (!runColumns.has("ciFix")) db.exec("ALTER TABLE runs ADD COLUMN ciFix INTEGER NOT NULL DEFAULT 0");
  // Lets a Review tile say whether the next step is Approve or Accept findings without loading the diff.
  if (!runColumns.has("changedFiles")) db.exec("ALTER TABLE runs ADD COLUMN changedFiles INTEGER");
  // The agent's final message, kept apart from the transcript so the card can show it as markdown.
  if (!runColumns.has("report")) {
    db.exec("ALTER TABLE runs ADD COLUMN report TEXT");
    const update = db.prepare("UPDATE runs SET report=? WHERE id=?");
    for (const row of db.prepare("SELECT id, output FROM runs WHERE status!='running'").all() as { id: string; output: string }[])
      update.run(reportFromOutput(row.output), row.id);
  }
  // Which kind of provider failure ended a run, so a retry can refuse to resume a session the provider rejects.
  if (!runColumns.has("failureKind")) {
    db.exec("ALTER TABLE runs ADD COLUMN failureKind TEXT");
    const update = db.prepare("UPDATE runs SET failureKind=? WHERE id=?");
    for (const row of db.prepare("SELECT id, error FROM runs WHERE status='failed' AND error LIKE '%Provider request failed%'").all() as { id: string; error: string }[])
      update.run(classifyProviderFailure(row.error.slice(row.error.indexOf("Provider request failed"))), row.id);
  }
  // The failed run a fresh-session recovery run replaced. Later runs on the card resume the recovery run's session.
  if (!runColumns.has("recoveryOf")) db.exec("ALTER TABLE runs ADD COLUMN recoveryOf TEXT");
  // Lets the attempt after a run timeout check the session is still there before continuing it.
  if (!runColumns.has("sessionFile")) db.exec("ALTER TABLE runs ADD COLUMN sessionFile TEXT");
  if (!runColumns.has("retryScheduled")) db.exec("ALTER TABLE runs ADD COLUMN retryScheduled INTEGER NOT NULL DEFAULT 0");
  if (!runColumns.has("stuck")) db.exec("ALTER TABLE runs ADD COLUMN stuck TEXT");
  const jobColumns = new Set((db.prepare("PRAGMA table_info(auto_review_jobs)").all() as { name: string }[]).map(column => column.name));
  if (!jobColumns.has("agent")) db.exec("ALTER TABLE auto_review_jobs ADD COLUMN agent TEXT NOT NULL DEFAULT ''");
  if (!jobColumns.has("interruptions")) db.exec("ALTER TABLE auto_review_jobs ADD COLUMN interruptions INTEGER NOT NULL DEFAULT 0");
  if (!jobColumns.has("changes")) db.exec("ALTER TABLE auto_review_jobs ADD COLUMN changes TEXT NOT NULL DEFAULT ''");
  if (!jobColumns.has("requeued")) db.exec("ALTER TABLE auto_review_jobs ADD COLUMN requeued INTEGER NOT NULL DEFAULT 0");
  // The run, tree and diff base the reviewer saw (`run:tree:base`). Unlike the fingerprint it ignores main's tip, so
  // Approve all can tell "main moved" from "the work changed". Older reviews keep '' and fall back to the fingerprint.
  if (!jobColumns.has("work")) db.exec("ALTER TABLE auto_review_jobs ADD COLUMN work TEXT NOT NULL DEFAULT ''");
  if (!jobColumns.has("humanChecks")) db.exec("ALTER TABLE auto_review_jobs ADD COLUMN humanChecks TEXT NOT NULL DEFAULT ''");
  if (!jobColumns.has("humanChecksTicked")) db.exec("ALTER TABLE auto_review_jobs ADD COLUMN humanChecksTicked TEXT NOT NULL DEFAULT ''");
  if (!jobColumns.has("humanChecksRevision")) db.exec("ALTER TABLE auto_review_jobs ADD COLUMN humanChecksRevision INTEGER NOT NULL DEFAULT 0");
  if (!jobColumns.has("humanChecksGeneration")) db.exec("ALTER TABLE auto_review_jobs ADD COLUMN humanChecksGeneration INTEGER NOT NULL DEFAULT 0");
  if (!jobColumns.has("handoff")) db.exec("ALTER TABLE auto_review_jobs ADD COLUMN handoff TEXT NOT NULL DEFAULT ''");
  if (!jobColumns.has("handoffPending")) db.exec("ALTER TABLE auto_review_jobs ADD COLUMN handoffPending INTEGER NOT NULL DEFAULT 0");
  if (!jobColumns.has("reviewedWork")) db.exec("ALTER TABLE auto_review_jobs ADD COLUMN reviewedWork TEXT NOT NULL DEFAULT ''");
  if (!jobColumns.has("reusedFrom")) db.exec("ALTER TABLE auto_review_jobs ADD COLUMN reusedFrom TEXT NOT NULL DEFAULT ''");
  if (!jobColumns.has("reviewedBase")) db.exec("ALTER TABLE auto_review_jobs ADD COLUMN reviewedBase TEXT NOT NULL DEFAULT ''");
  if (!jobColumns.has("reviewedTree")) db.exec("ALTER TABLE auto_review_jobs ADD COLUMN reviewedTree TEXT NOT NULL DEFAULT ''");
  // Older attempts and reviews keep NULL usage so the UI shows "—" rather than an invented 0.
  for (const [table, columns] of [["runs", runColumns], ["auto_review_jobs", jobColumns]] as const)
    for (const definition of usageDefinitions.split(", "))
      if (!columns.has(definition.split(" ")[0])) db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  // Older job tables reject 'pull_request' (an agent approval that opened a PR) and 'approved' (an agent approval
  // waiting for your Approve). SQLite cannot alter a CHECK, so rebuild the table from its current definition, which
  // already lists every column added above, in order. Approvals used to be stored as needs_human with an
  // "Agent approved: " prefix; those move to 'approved' in the same transaction.
  const jobSchema = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='auto_review_jobs'").get() as { sql: string }).sql;
  if (!jobSchema.includes("'approved'")) {
    const rebuilt = jobSchema.replace(/^CREATE TABLE (?:"auto_review_jobs"|auto_review_jobs)/, "CREATE TABLE auto_review_jobs_new")
      .replace(/CHECK\(state IN \('running','needs_human','merged'(?:,'pull_request')?\)\)/, "CHECK(state IN ('running','needs_human','approved','merged','pull_request'))");
    if (!rebuilt.includes("'approved'") || !rebuilt.includes("auto_review_jobs_new")) throw new Error("Unrecognized auto_review_jobs schema; cannot add the approved state");
    db.exec(`${rebuilt};
      INSERT INTO auto_review_jobs_new SELECT * FROM auto_review_jobs;
      DROP TABLE auto_review_jobs;
      ALTER TABLE auto_review_jobs_new RENAME TO auto_review_jobs;
      UPDATE auto_review_jobs SET state='approved', details=substr(details, 17) WHERE state='needs_human' AND substr(details, 1, 16)='Agent approved: ';`);
  }
  // After any rebuild above, which drops the table's indexes. Card lookups total each card's review spend.
  db.exec("CREATE INDEX IF NOT EXISTS auto_review_jobs_card ON auto_review_jobs(cardId)");
  const approvalColumns = new Set((db.prepare("PRAGMA table_info(approvals)").all() as { name: string }[]).map(column => column.name));
  if (!approvalColumns.has("preparedHead")) db.exec("ALTER TABLE approvals ADD COLUMN preparedHead TEXT");
  if (!approvalColumns.has("merged")) db.exec("ALTER TABLE approvals ADD COLUMN merged INTEGER NOT NULL DEFAULT 0");

  // Web Push subscriptions and what each card has already notified about (see server/push.ts).
  db.exec(`CREATE TABLE IF NOT EXISTS push_subscriptions (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, createdAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS push_seen (cardId TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('turn','failed','stuck')), PRIMARY KEY (cardId, kind));
    CREATE TABLE IF NOT EXISTS push_digest (id INTEGER PRIMARY KEY CHECK(id=1), sentAt TEXT NOT NULL);`);
  // Older tables reject 'stuck'. SQLite cannot alter a CHECK, so rebuild the table; it has only these two columns.
  const seenSchema = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='push_seen'").get() as { sql: string }).sql;
  if (!seenSchema.includes("'stuck'")) db.exec(`CREATE TABLE push_seen_new (cardId TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('turn','failed','stuck')), PRIMARY KEY (cardId, kind));
    INSERT INTO push_seen_new SELECT cardId, kind FROM push_seen;
    DROP TABLE push_seen;
    ALTER TABLE push_seen_new RENAME TO push_seen;`);
}
