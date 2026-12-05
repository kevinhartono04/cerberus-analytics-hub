import {senseHistoryTransportSql,decodeSenseHistoryTransport} from "./ludios-sense-history-transport";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import postgres from "postgres";
import { supabaseCa } from "@/lib/supabase-ca";
import { senseHistoryWindowSql } from "@/lib/ludios-sense-history-window";
import { countSenseRead } from "@/lib/ludios-sense-transfer";

import type {
  AppUser,
  GeneratedSpec,
  GenerationPack,
  LibraryData,
  LibraryEvent,
  LibraryPayload,
  LibrarySnapshot,
  PlatformAdPayload,
  PartnerDomainAccess,
  SavedSpecSummary,
  UserRole,
} from "@/lib/types";
import type { GameplayAlertSettings, GameplayAlertState, GameplayAlertTarget } from "@/lib/gameplay-alerts";
import type { AdMetricAlertState } from "@/lib/ad-metric-alerts";
import { generatedSpecSchema, userRoleSchema } from "@/lib/types";

const seedPath = path.join(process.cwd(), "data", "analytics_reference_library.json");
const localSqlitePath = path.join(process.cwd(), "data", "analytics.sqlite");

let cachedLibraryData: LibraryData | null = null;
let cachedSnapshot: LibrarySnapshot | null = null;
let sqlClient: postgres.Sql | null = null;
let savedSpecsTableReady: Promise<void> | null = null;
let appUsersTableReady: Promise<void> | null = null;
let techLaunchCacheTableReady: Promise<void> | null = null;
let partnerAccessTablesReady: Promise<void> | null = null;
let gameplayAlertTablesReady: Promise<void> | null = null;
let incentConfigValidatorSettingsTableReady: Promise<void> | null = null;

function getDatabaseUrl() {
  return (
    process.env.CEREBRAL_DATABASE_URL ||
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    process.env.POSTGRES_PRISMA_URL ||
    process.env.POSTGRES_URL_NON_POOLING
  );
}

function shouldUseLocalSqlite() {
  return !getDatabaseUrl() && fs.existsSync(localSqlitePath);
}

function sqliteLiteral(value: string) {
  return `'${value.replaceAll("'", "''")}'`;
}

function sqliteJsonRows<T>(sql: string, maxBuffer = 1024 * 1024 * 32): T[] {
  const output = execFileSync("sqlite3", ["-cmd", ".timeout 5000", "-json", localSqlitePath, sql], {
    encoding: "utf8",
    maxBuffer,
  }).trim();
  return output ? (JSON.parse(output) as T[]) : [];
}

function sqliteExec(sql: string) {
  // Large app icons are persisted as data URLs. Passing the SQL as a process
  // argument hits the operating system's argument-size limit, so stream it.
  execFileSync("sqlite3", ["-cmd", ".timeout 5000", localSqlitePath], {
    encoding: "utf8",
    input: sql,
    maxBuffer: 1024 * 1024 * 32,
  });
}

function sqliteColumnExists(table: string, column: string) {
  return sqliteJsonRows<{ name: string }>(`PRAGMA table_info(${table})`).some((row) => row.name === column);
}

function asString(value: unknown) {
  return value == null ? "" : String(value);
}

function getLibraryData() {
  if (!cachedLibraryData) {
    cachedLibraryData = JSON.parse(fs.readFileSync(seedPath, "utf8")) as LibraryData;
  }
  return cachedLibraryData;
}

function getSection(section: string) {
  const rows = getLibraryData()[section as keyof LibraryData];
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

function getSql() {
  const databaseUrl = getDatabaseUrl();

  if (!databaseUrl) {
    throw new Error(
      "A Postgres connection string is required for saved spec storage. Set DATABASE_URL, POSTGRES_URL, POSTGRES_PRISMA_URL, or POSTGRES_URL_NON_POOLING in Vercel.",
    );
  }

  if (!sqlClient) {
    const hostname = new URL(databaseUrl).hostname;
    const isSupabase = hostname.endsWith(".pooler.supabase.com") || hostname.endsWith(".supabase.co");
    sqlClient = postgres(databaseUrl, {
      max: 1,
      prepare: false,
      connect_timeout: 15,
      ...(isSupabase ? { ssl: { ca: supabaseCa, rejectUnauthorized: true } } : {}),
    });
  }

  return sqlClient;
}

async function ensureSavedSpecsTable() {
  if (!savedSpecsTableReady) {
    const sql = getSql();
    savedSpecsTableReady = sql.begin(async (transaction) => {
      await transaction`
        CREATE TABLE IF NOT EXISTS saved_specs (
          id TEXT PRIMARY KEY NOT NULL,
          game_title TEXT NOT NULL,
          genre TEXT NOT NULL,
          status TEXT NOT NULL,
          event_count INTEGER NOT NULL,
          payload_count INTEGER NOT NULL,
          generated_at TEXT NOT NULL,
          saved_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          payload TEXT NOT NULL
        )
      `;
      await transaction`ALTER TABLE saved_specs ADD COLUMN IF NOT EXISTS owner_user_id TEXT`;
      await transaction`ALTER TABLE saved_specs ADD COLUMN IF NOT EXISTS owner_email TEXT`;
      await transaction`ALTER TABLE saved_specs ADD COLUMN IF NOT EXISTS owner_name TEXT`;
      await transaction`ALTER TABLE saved_specs ADD COLUMN IF NOT EXISTS app_icon_data_url TEXT`;
    })
      .then(() => undefined)
      .catch((error) => {
        savedSpecsTableReady = null;
        throw error;
      });
  }

  await savedSpecsTableReady;
  return getSql();
}

function ensureSqliteSavedSpecsTable() {
  sqliteExec(`
    CREATE TABLE IF NOT EXISTS saved_specs (
      id TEXT PRIMARY KEY NOT NULL,
      game_title TEXT NOT NULL,
      genre TEXT NOT NULL,
      status TEXT NOT NULL,
      event_count INTEGER NOT NULL,
      payload_count INTEGER NOT NULL,
      generated_at TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload TEXT NOT NULL
    )
  `);
  if (!sqliteColumnExists("saved_specs", "owner_user_id")) {
    sqliteExec("ALTER TABLE saved_specs ADD COLUMN owner_user_id TEXT");
  }
  if (!sqliteColumnExists("saved_specs", "owner_email")) {
    sqliteExec("ALTER TABLE saved_specs ADD COLUMN owner_email TEXT");
  }
  if (!sqliteColumnExists("saved_specs", "owner_name")) {
    sqliteExec("ALTER TABLE saved_specs ADD COLUMN owner_name TEXT");
  }
  if (!sqliteColumnExists("saved_specs", "app_icon_data_url")) {
    sqliteExec("ALTER TABLE saved_specs ADD COLUMN app_icon_data_url TEXT");
  }
}

async function ensureAppUsersTable() {
  if (!appUsersTableReady) {
    const sql = getSql();
    appUsersTableReady = sql`
      CREATE TABLE IF NOT EXISTS app_users (
        id TEXT PRIMARY KEY NOT NULL,
        email TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `
      .then(() => undefined)
      .catch((error) => {
        appUsersTableReady = null;
        throw error;
      });
  }

  await appUsersTableReady;
  return getSql();
}

function ensureSqliteAppUsersTable() {
  sqliteExec(`
    CREATE TABLE IF NOT EXISTS app_users (
      id TEXT PRIMARY KEY NOT NULL,
      email TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
}

async function ensureTechLaunchCacheTable() {
  if (!techLaunchCacheTableReady) {
    const sql = getSql();
    techLaunchCacheTableReady = sql`
      CREATE TABLE IF NOT EXISTS tech_launch_readiness_cache (
        cache_key TEXT PRIMARY KEY NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )
    `
      .then(() => undefined)
      .catch((error) => {
        techLaunchCacheTableReady = null;
        throw error;
      });
  }

  await techLaunchCacheTableReady;
  return getSql();
}

function ensureSqliteTechLaunchCacheTable() {
  sqliteExec(`
    CREATE TABLE IF NOT EXISTS tech_launch_readiness_cache (
      cache_key TEXT PRIMARY KEY NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )
  `);
}

const defaultIncentConfigMediaSources = ["freecash_int", "puzzleplay_int", "adjoe_int", "scrambly_int", "kashkick_int"];

async function ensureIncentConfigValidatorSettingsTable() {
  if (!incentConfigValidatorSettingsTableReady) {
    const sql = getSql();
    incentConfigValidatorSettingsTableReady = sql.begin(async (transaction) => {
      await transaction`
        CREATE TABLE IF NOT EXISTS incent_config_validator_settings (
          app_name TEXT PRIMARY KEY NOT NULL,
          media_sources TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          updated_by TEXT NOT NULL
        )
      `;
    }).then(() => undefined).catch((error) => { incentConfigValidatorSettingsTableReady = null; throw error; });
  }
  await incentConfigValidatorSettingsTableReady;
  return getSql();
}

function ensureSqliteIncentConfigValidatorSettingsTable() {
  sqliteExec(`
    CREATE TABLE IF NOT EXISTS incent_config_validator_settings (
      app_name TEXT PRIMARY KEY NOT NULL,
      media_sources TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL
    )
  `);
}

async function ensureGameplayAlertTables() {
  if (!gameplayAlertTablesReady) {
    const sql = getSql();
    gameplayAlertTablesReady = sql.begin(async (transaction) => {
      await transaction`
        CREATE TABLE IF NOT EXISTS gameplay_alert_settings (
          id TEXT PRIMARY KEY NOT NULL,
          dashboard_normal_threshold DOUBLE PRECISION NOT NULL DEFAULT 0.4,
          dashboard_hard_threshold DOUBLE PRECISION NOT NULL DEFAULT 0.7,
          dashboard_min_players INTEGER NOT NULL DEFAULT 100,
          dashboard_exclude_test_countries BOOLEAN NOT NULL DEFAULT FALSE,
          normal_threshold DOUBLE PRECISION NOT NULL,
          hard_threshold DOUBLE PRECISION NOT NULL,
          min_players INTEGER NOT NULL,
          exclude_test_countries BOOLEAN NOT NULL DEFAULT TRUE,
          ad_metric_z_score_threshold DOUBLE PRECISION NOT NULL DEFAULT 3,
          alert_targets TEXT NOT NULL DEFAULT '[{"appName":"stacksmash","platforms":["android","ios"],"appVersion":""}]',
          updated_at TEXT NOT NULL,
          updated_by TEXT NOT NULL
        )
      `;
      await transaction`ALTER TABLE gameplay_alert_settings ADD COLUMN IF NOT EXISTS dashboard_normal_threshold DOUBLE PRECISION NOT NULL DEFAULT 0.4`;
      await transaction`ALTER TABLE gameplay_alert_settings ADD COLUMN IF NOT EXISTS dashboard_hard_threshold DOUBLE PRECISION NOT NULL DEFAULT 0.7`;
      await transaction`ALTER TABLE gameplay_alert_settings ADD COLUMN IF NOT EXISTS dashboard_min_players INTEGER NOT NULL DEFAULT 100`;
      await transaction`ALTER TABLE gameplay_alert_settings ADD COLUMN IF NOT EXISTS dashboard_exclude_test_countries BOOLEAN NOT NULL DEFAULT FALSE`;
      await transaction`ALTER TABLE gameplay_alert_settings ADD COLUMN IF NOT EXISTS alert_targets TEXT`;
      await transaction`ALTER TABLE gameplay_alert_settings ADD COLUMN IF NOT EXISTS exclude_test_countries BOOLEAN NOT NULL DEFAULT TRUE`;
      await transaction`ALTER TABLE gameplay_alert_settings ALTER COLUMN exclude_test_countries SET DEFAULT TRUE`;
      await transaction`ALTER TABLE gameplay_alert_settings ADD COLUMN IF NOT EXISTS ad_metric_z_score_threshold DOUBLE PRECISION NOT NULL DEFAULT 3`;
      await transaction`ALTER TABLE gameplay_alert_settings ALTER COLUMN ad_metric_z_score_threshold SET DEFAULT 3`;
      await transaction`UPDATE gameplay_alert_settings SET ad_metric_z_score_threshold = 3 WHERE ad_metric_z_score_threshold = 2`;
      await transaction`UPDATE gameplay_alert_settings SET alert_targets = '[{"appName":"stacksmash","platforms":["android","ios"],"appVersion":""}]' WHERE alert_targets IS NULL`;
      // Upgrade only the historical seeded target. Admin-configured target
      // lists remain untouched, while the default now evaluates all versions.
      await transaction`UPDATE gameplay_alert_settings SET alert_targets = '[{"appName":"stacksmash","platforms":["android","ios"],"appVersion":""}]' WHERE id = 'global' AND alert_targets = '[{"appName":"stacksmash","platforms":["android","ios"],"appVersion":"0.2.0"}]'`;
      await transaction`
        CREATE TABLE IF NOT EXISTS ad_metric_alert_states (
          alert_key TEXT PRIMARY KEY NOT NULL,
          metric TEXT NOT NULL,
          app_name TEXT NOT NULL,
          platform TEXT NOT NULL,
          app_version TEXT NOT NULL,
          cohort_group TEXT NOT NULL DEFAULT 'all',
          status TEXT NOT NULL,
          first_seen_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          resolved_at TEXT,
          current_value DOUBLE PRECISION NOT NULL,
          baseline_mean DOUBLE PRECISION NOT NULL,
          baseline_stddev DOUBLE PRECISION NOT NULL,
          z_score DOUBLE PRECISION NOT NULL,
          threshold DOUBLE PRECISION NOT NULL,
          slack_open_delivered_at TEXT
        )
      `;
      await transaction`ALTER TABLE ad_metric_alert_states ADD COLUMN IF NOT EXISTS cohort_group TEXT NOT NULL DEFAULT 'all'`;
      await transaction`
        CREATE TABLE IF NOT EXISTS gameplay_alert_states (
          alert_key TEXT PRIMARY KEY NOT NULL,
          alert_kind TEXT NOT NULL DEFAULT 'daily',
          app_name TEXT NOT NULL,
          platform TEXT NOT NULL,
          app_version TEXT NOT NULL,
          level INTEGER NOT NULL,
          level_id TEXT,
          layout_bank_id TEXT,
          layout_hash TEXT,
          difficulty_tier TEXT NOT NULL,
          status TEXT NOT NULL,
          first_seen_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          resolved_at TEXT,
          superseded_at TEXT,
          last_fail_rate DOUBLE PRECISION NOT NULL,
          last_reached_players INTEGER NOT NULL,
          threshold DOUBLE PRECISION NOT NULL,
          slack_open_delivered_at TEXT,
          slack_pending_delivered_at TEXT,
          slack_resolved_delivered_at TEXT
        )
      `;
      await transaction`ALTER TABLE gameplay_alert_states ADD COLUMN IF NOT EXISTS layout_bank_id TEXT`;
      await transaction`ALTER TABLE gameplay_alert_states ADD COLUMN IF NOT EXISTS level_id TEXT`;
      await transaction`ALTER TABLE gameplay_alert_states ADD COLUMN IF NOT EXISTS alert_kind TEXT NOT NULL DEFAULT 'daily'`;
      await transaction`ALTER TABLE gameplay_alert_states ADD COLUMN IF NOT EXISTS layout_hash TEXT`;
      await transaction`ALTER TABLE gameplay_alert_states ADD COLUMN IF NOT EXISTS superseded_at TEXT`;
      await transaction`ALTER TABLE gameplay_alert_states ADD COLUMN IF NOT EXISTS slack_pending_delivered_at TEXT`;
      await transaction`
        CREATE TABLE IF NOT EXISTS gameplay_alert_evaluation_runs (
          id TEXT PRIMARY KEY NOT NULL,
          evaluated_at TEXT NOT NULL,
          filters TEXT NOT NULL,
          result TEXT NOT NULL,
          transition_count INTEGER NOT NULL,
          source TEXT NOT NULL DEFAULT 'cron'
        )
      `;
      await transaction`
        CREATE TABLE IF NOT EXISTS gameplay_alert_query_jobs (
          evaluation_key TEXT PRIMARY KEY NOT NULL,
          job_key TEXT NOT NULL,
          filters TEXT NOT NULL,
          status TEXT NOT NULL,
          submitted_at TEXT NOT NULL,
          completed_at TEXT,
          slack_status_delivered_at TEXT,
          error TEXT
        )
      `;
      await transaction`ALTER TABLE gameplay_alert_evaluation_runs ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'cron'`;
      await transaction`ALTER TABLE gameplay_alert_query_jobs ADD COLUMN IF NOT EXISTS slack_status_delivered_at TEXT`;
    }).then(() => undefined).catch((error) => { gameplayAlertTablesReady = null; throw error; });
  }
  await gameplayAlertTablesReady;
  return getSql();
}

function ensureSqliteGameplayAlertTables() {
  sqliteExec(`
    CREATE TABLE IF NOT EXISTS gameplay_alert_settings (
      id TEXT PRIMARY KEY NOT NULL,
      dashboard_normal_threshold REAL NOT NULL DEFAULT 0.4,
      dashboard_hard_threshold REAL NOT NULL DEFAULT 0.7,
      dashboard_min_players INTEGER NOT NULL DEFAULT 100,
      dashboard_exclude_test_countries INTEGER NOT NULL DEFAULT 0,
      normal_threshold REAL NOT NULL, hard_threshold REAL NOT NULL,
      min_players INTEGER NOT NULL,
      exclude_test_countries INTEGER NOT NULL DEFAULT 1,
      ad_metric_z_score_threshold REAL NOT NULL DEFAULT 3,
      alert_targets TEXT NOT NULL DEFAULT '[{"appName":"stacksmash","platforms":["android","ios"],"appVersion":""}]',
      updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gameplay_alert_states (
      alert_key TEXT PRIMARY KEY NOT NULL, alert_kind TEXT NOT NULL DEFAULT 'daily', app_name TEXT NOT NULL, platform TEXT NOT NULL, app_version TEXT NOT NULL,
      level INTEGER NOT NULL, level_id TEXT, layout_bank_id TEXT, layout_hash TEXT, difficulty_tier TEXT NOT NULL, status TEXT NOT NULL, first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL, resolved_at TEXT, superseded_at TEXT, last_fail_rate REAL NOT NULL, last_reached_players INTEGER NOT NULL,
      threshold REAL NOT NULL, slack_open_delivered_at TEXT, slack_pending_delivered_at TEXT, slack_resolved_delivered_at TEXT
    );
    CREATE TABLE IF NOT EXISTS ad_metric_alert_states (
      alert_key TEXT PRIMARY KEY NOT NULL, metric TEXT NOT NULL, app_name TEXT NOT NULL, platform TEXT NOT NULL, app_version TEXT NOT NULL, cohort_group TEXT NOT NULL DEFAULT 'all',
      status TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, resolved_at TEXT,
      current_value REAL NOT NULL, baseline_mean REAL NOT NULL, baseline_stddev REAL NOT NULL, z_score REAL NOT NULL, threshold REAL NOT NULL,
      slack_open_delivered_at TEXT
    );
    CREATE TABLE IF NOT EXISTS gameplay_alert_evaluation_runs (
      id TEXT PRIMARY KEY NOT NULL, evaluated_at TEXT NOT NULL, filters TEXT NOT NULL, result TEXT NOT NULL,
      transition_count INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'cron'
    );
    CREATE TABLE IF NOT EXISTS gameplay_alert_query_jobs (
      evaluation_key TEXT PRIMARY KEY NOT NULL, job_key TEXT NOT NULL, filters TEXT NOT NULL, status TEXT NOT NULL,
      submitted_at TEXT NOT NULL, completed_at TEXT, slack_status_delivered_at TEXT, error TEXT
    );
  `);
  if (!sqliteColumnExists("gameplay_alert_settings", "dashboard_normal_threshold")) sqliteExec("ALTER TABLE gameplay_alert_settings ADD COLUMN dashboard_normal_threshold REAL NOT NULL DEFAULT 0.4");
  if (!sqliteColumnExists("gameplay_alert_settings", "dashboard_hard_threshold")) sqliteExec("ALTER TABLE gameplay_alert_settings ADD COLUMN dashboard_hard_threshold REAL NOT NULL DEFAULT 0.7");
  if (!sqliteColumnExists("gameplay_alert_settings", "dashboard_min_players")) sqliteExec("ALTER TABLE gameplay_alert_settings ADD COLUMN dashboard_min_players INTEGER NOT NULL DEFAULT 100");
  if (!sqliteColumnExists("gameplay_alert_settings", "dashboard_exclude_test_countries")) sqliteExec("ALTER TABLE gameplay_alert_settings ADD COLUMN dashboard_exclude_test_countries INTEGER NOT NULL DEFAULT 0");
  if (!sqliteColumnExists("gameplay_alert_settings", "alert_targets")) {
    sqliteExec("ALTER TABLE gameplay_alert_settings ADD COLUMN alert_targets TEXT");
    sqliteExec("UPDATE gameplay_alert_settings SET alert_targets = '[{\"appName\":\"stacksmash\",\"platforms\":[\"android\",\"ios\"],\"appVersion\":\"\"}]' WHERE alert_targets IS NULL");
  }
  if (!sqliteColumnExists("gameplay_alert_settings", "exclude_test_countries")) sqliteExec("ALTER TABLE gameplay_alert_settings ADD COLUMN exclude_test_countries INTEGER NOT NULL DEFAULT 1");
  if (!sqliteColumnExists("gameplay_alert_settings", "ad_metric_z_score_threshold")) sqliteExec("ALTER TABLE gameplay_alert_settings ADD COLUMN ad_metric_z_score_threshold REAL NOT NULL DEFAULT 3");
  sqliteExec("UPDATE gameplay_alert_settings SET ad_metric_z_score_threshold = 3 WHERE ad_metric_z_score_threshold = 2");
  sqliteExec("UPDATE gameplay_alert_settings SET alert_targets = '[{\"appName\":\"stacksmash\",\"platforms\":[\"android\",\"ios\"],\"appVersion\":\"\"}]' WHERE id = 'global' AND alert_targets = '[{\"appName\":\"stacksmash\",\"platforms\":[\"android\",\"ios\"],\"appVersion\":\"0.2.0\"}]'");
  if (!sqliteColumnExists("gameplay_alert_states", "layout_bank_id")) sqliteExec("ALTER TABLE gameplay_alert_states ADD COLUMN layout_bank_id TEXT");
  if (!sqliteColumnExists("gameplay_alert_states", "level_id")) sqliteExec("ALTER TABLE gameplay_alert_states ADD COLUMN level_id TEXT");
  if (!sqliteColumnExists("gameplay_alert_states", "alert_kind")) sqliteExec("ALTER TABLE gameplay_alert_states ADD COLUMN alert_kind TEXT NOT NULL DEFAULT 'daily'");
  if (!sqliteColumnExists("gameplay_alert_states", "layout_hash")) sqliteExec("ALTER TABLE gameplay_alert_states ADD COLUMN layout_hash TEXT");
  if (!sqliteColumnExists("gameplay_alert_states", "superseded_at")) sqliteExec("ALTER TABLE gameplay_alert_states ADD COLUMN superseded_at TEXT");
  if (!sqliteColumnExists("gameplay_alert_states", "slack_pending_delivered_at")) sqliteExec("ALTER TABLE gameplay_alert_states ADD COLUMN slack_pending_delivered_at TEXT");
  if (!sqliteColumnExists("ad_metric_alert_states", "cohort_group")) sqliteExec("ALTER TABLE ad_metric_alert_states ADD COLUMN cohort_group TEXT NOT NULL DEFAULT 'all'");
  if (!sqliteColumnExists("gameplay_alert_evaluation_runs", "source")) sqliteExec("ALTER TABLE gameplay_alert_evaluation_runs ADD COLUMN source TEXT NOT NULL DEFAULT 'cron'");
  if (!sqliteColumnExists("gameplay_alert_query_jobs", "slack_status_delivered_at")) sqliteExec("ALTER TABLE gameplay_alert_query_jobs ADD COLUMN slack_status_delivered_at TEXT");
}

async function ensurePartnerAccessTables() {
  if (!partnerAccessTablesReady) {
    const sql = getSql();
    partnerAccessTablesReady = sql.begin(async (transaction) => {
      await transaction`
        CREATE TABLE IF NOT EXISTS partner_access_domains (
          domain TEXT PRIMARY KEY NOT NULL,
          enabled TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          created_by TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )
      `;
      await transaction`
        CREATE TABLE IF NOT EXISTS partner_access_domain_apps (
          domain TEXT NOT NULL,
          app_name TEXT NOT NULL,
          PRIMARY KEY (domain, app_name)
        )
      `;
    })
      .then(() => undefined)
      .catch((error) => {
        partnerAccessTablesReady = null;
        throw error;
      });
  }

  await partnerAccessTablesReady;
  return getSql();
}

function ensureSqlitePartnerAccessTables() {
  sqliteExec(`
    CREATE TABLE IF NOT EXISTS partner_access_domains (
      domain TEXT PRIMARY KEY NOT NULL,
      enabled TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_by TEXT NOT NULL,
      updated_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS partner_access_domain_apps (
      domain TEXT NOT NULL,
      app_name TEXT NOT NULL,
      PRIMARY KEY (domain, app_name)
    );
  `);
}

export function getLibrarySnapshot(): LibrarySnapshot {
  if (cachedSnapshot) return cachedSnapshot;

  const events = getSection("event_catalog").map(
    (row): LibraryEvent => ({
      eventName: asString(row.event_name),
      featurePack: asString(row.feature_pack),
      category: asString(row.category),
      standardStatus: asString(row.standard_status),
      triggerDescription: asString(row.trigger_description),
      argumentType: asString(row.argument_type),
      argumentDescription: asString(row.argument_description),
      argumentExamples: asString(row.argument_examples),
      sourceCoverage: asString(row.source_coverage),
      canonicalPayloadFields: asString(row.canonical_payload_fields),
      generatorGuidance: asString(row.generator_guidance),
    }),
  );

  const payloads = getSection("payload_fields").map(
    (row): LibraryPayload => ({
      eventName: asString(row.event_name),
      featurePack: asString(row.feature_pack),
      category: asString(row.category),
      fieldName: asString(row.field_name),
      canonicalFieldName: asString(row.canonical_field_name),
      fieldDescription: asString(row.field_description),
      example: asString(row.example),
      dataType: asString(row.data_type),
      requiredness: asString(row.requiredness),
      note: asString(row.note),
      sourceLabel: asString(row.source_label),
      sourceGame: asString(row.source_game),
    }),
  );

  const generationPacks = getSection("generation_packs").map(
    (row): GenerationPack => ({
      featurePack: asString(row.feature_pack),
      applicableWhen: asString(row.applicable_when),
      recommendedEventsOrPlatformEvents: asString(row.recommended_events_or_platform_events),
      launchPriority: asString(row.launch_priority),
      notes: asString(row.notes),
    }),
  );

  const platformAdPayloads = getSection("platform_ad_payloads").map(
    (row): PlatformAdPayload => ({
      platformEventName: asString(row.platform_event_name),
      adFamily: asString(row.ad_family),
      description: asString(row.description),
      fieldName: asString(row.field_name),
      canonicalFieldName: asString(row.canonical_field_name),
      fieldDescription: asString(row.field_description),
      example: asString(row.example),
      dataType: asString(row.data_type),
      requiredness: asString(row.requiredness),
      featurePack: asString(row.feature_pack),
      sourceLabel: asString(row.source_label),
      sourceGame: asString(row.source_game),
    }),
  );

  cachedSnapshot = {
    events,
    payloads,
    generationPacks,
    governanceDecisions: getSection("governance_decisions") as Array<Record<string, string>>,
    platformAdPayloads,
    scenarios: getSection("scenario_library") as Array<Record<string, string>>,
  };
  return cachedSnapshot;
}

function specStatus(spec: GeneratedSpec) {
  if (!spec.generatedEvents.length) return "Draft";
  if (spec.generatedEvents.some((event) => event.status === "Needs changes")) return "Needs changes";
  if (spec.generatedEvents.every((event) => event.status === "Reviewed")) return "Reviewed";
  return "Draft";
}

function specPayloadCount(spec: GeneratedSpec) {
  return spec.generatedEvents.reduce((total, event) => total + event.payloadFields.length, 0) + spec.platformAdPayloads.length;
}

function rowToSavedSpecSummary(row: Record<string, unknown>): SavedSpecSummary {
  const ownerUserId = asString(row.owner_user_id);
  const ownerEmail = asString(row.owner_email);
  const ownerName = asString(row.owner_name);
  const appIconDataUrl = asString(row.app_icon_data_url);
  return {
    id: asString(row.id),
    gameTitle: asString(row.game_title),
    genre: asString(row.genre),
    status: asString(row.status),
    eventCount: Number(row.event_count ?? 0),
    payloadCount: Number(row.payload_count ?? 0),
    generatedAt: asString(row.generated_at),
    savedAt: asString(row.saved_at),
    updatedAt: asString(row.updated_at),
    ...(appIconDataUrl ? { appIconDataUrl } : {}),
    ...(ownerUserId ? { ownerUserId } : {}),
    ...(ownerEmail ? { ownerEmail } : {}),
    ...(ownerName ? { ownerName } : {}),
  };
}

function rowToAppUser(row: Record<string, unknown>): AppUser {
  return {
    id: asString(row.id),
    email: asString(row.email),
    name: asString(row.name),
    role: userRoleSchema.catch("viewer").parse(asString(row.role)),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function roleRank(role: UserRole) {
  return role === "admin" ? 3 : role === "editor" ? 2 : 1;
}

function syncedRole(existingRole: UserRole, configuredRole: UserRole) {
  return roleRank(configuredRole) > roleRank(existingRole) ? configuredRole : existingRole;
}

export async function listSavedSpecs(): Promise<SavedSpecSummary[]> {
  if (shouldUseLocalSqlite()) {
    ensureSqliteSavedSpecsTable();
    const rows = sqliteJsonRows<Record<string, unknown>>(`
      SELECT id, game_title, genre, status, event_count, payload_count, generated_at, saved_at, updated_at,
        owner_user_id, owner_email, owner_name, app_icon_data_url
      FROM saved_specs
      ORDER BY updated_at DESC
    `);
    return rows.map((row) => rowToSavedSpecSummary(row));
  }

  const sql = await ensureSavedSpecsTable();
  const rows = await sql`
    SELECT id, game_title, genre, status, event_count, payload_count, generated_at, saved_at, updated_at,
      owner_user_id, owner_email, owner_name, app_icon_data_url
    FROM saved_specs
    ORDER BY updated_at DESC
  `;
  return rows.map((row) => rowToSavedSpecSummary(row));
}

export async function getSavedSpecSummary(id: string): Promise<SavedSpecSummary | null> {
  if (shouldUseLocalSqlite()) {
    ensureSqliteSavedSpecsTable();
    const [row] = sqliteJsonRows<Record<string, unknown>>(`
      SELECT id, game_title, genre, status, event_count, payload_count, generated_at, saved_at, updated_at,
        owner_user_id, owner_email, owner_name, app_icon_data_url
      FROM saved_specs
      WHERE id = ${sqliteLiteral(id)}
      LIMIT 1
    `);
    return row ? rowToSavedSpecSummary(row) : null;
  }

  const sql = await ensureSavedSpecsTable();
  const [row] = await sql`
    SELECT id, game_title, genre, status, event_count, payload_count, generated_at, saved_at, updated_at,
      owner_user_id, owner_email, owner_name, app_icon_data_url
    FROM saved_specs
    WHERE id = ${id}
    LIMIT 1
  `;
  return row ? rowToSavedSpecSummary(row) : null;
}

export async function getSavedSpec(id: string): Promise<GeneratedSpec | null> {
  if (shouldUseLocalSqlite()) {
    ensureSqliteSavedSpecsTable();
    const [row] = sqliteJsonRows<{ payload: string }>(`
      SELECT payload
      FROM saved_specs
      WHERE id = ${sqliteLiteral(id)}
      LIMIT 1
    `);
    if (!row) return null;
    return generatedSpecSchema.parse(JSON.parse(row.payload));
  }

  const sql = await ensureSavedSpecsTable();
  const [row] = await sql<{ payload: string }[]>`
    SELECT payload
    FROM saved_specs
    WHERE id = ${id}
    LIMIT 1
  `;
  if (!row) return null;
  return generatedSpecSchema.parse(JSON.parse(row.payload));
}

export async function saveSpec(specInput: unknown, owner: AppUser): Promise<SavedSpecSummary> {
  const spec = generatedSpecSchema.parse(specInput);
  const existing = shouldUseLocalSqlite()
    ? (ensureSqliteSavedSpecsTable(),
      sqliteJsonRows<{ saved_at: string; owner_user_id: string | null; owner_email: string | null; owner_name: string | null }>(`
        SELECT saved_at, owner_user_id, owner_email, owner_name
        FROM saved_specs
        WHERE id = ${sqliteLiteral(spec.id)}
        LIMIT 1
      `)[0])
    : undefined;
  const now = new Date().toISOString();
  const savedAt = existing?.saved_at ?? now;
  const ownerUserId = existing ? asString(existing.owner_user_id) : owner.id;
  const ownerEmail = existing ? asString(existing.owner_email) : owner.email;
  const ownerName = existing ? asString(existing.owner_name) : owner.name;
  const status = specStatus(spec);
  const eventCount = spec.generatedEvents.length;
  const payloadCount = specPayloadCount(spec);
  const appIconDataUrl = spec.appIconDataUrl ?? "";

  if (shouldUseLocalSqlite()) {
    sqliteExec(`
      INSERT INTO saved_specs (
        id, game_title, genre, status, event_count, payload_count, generated_at, saved_at, updated_at,
        owner_user_id, owner_email, owner_name, app_icon_data_url, payload
      )
      VALUES (
        ${sqliteLiteral(spec.id)},
        ${sqliteLiteral(spec.intake.gameTitle)},
        ${sqliteLiteral(spec.intake.genre)},
        ${sqliteLiteral(status)},
        ${eventCount},
        ${payloadCount},
        ${sqliteLiteral(spec.generatedAt)},
        ${sqliteLiteral(savedAt)},
        ${sqliteLiteral(now)},
        ${sqliteLiteral(ownerUserId)},
        ${sqliteLiteral(ownerEmail)},
        ${sqliteLiteral(ownerName)},
        ${sqliteLiteral(appIconDataUrl)},
        ${sqliteLiteral(JSON.stringify(spec))}
      )
      ON CONFLICT(id) DO UPDATE SET
        game_title = excluded.game_title,
        genre = excluded.genre,
        status = excluded.status,
        event_count = excluded.event_count,
        payload_count = excluded.payload_count,
        generated_at = excluded.generated_at,
        updated_at = excluded.updated_at,
        app_icon_data_url = excluded.app_icon_data_url,
        payload = excluded.payload
    `);

    return {
      id: spec.id,
      gameTitle: spec.intake.gameTitle,
      genre: spec.intake.genre,
      status,
      eventCount,
      payloadCount,
      generatedAt: spec.generatedAt,
      savedAt,
      updatedAt: now,
      ...(appIconDataUrl ? { appIconDataUrl } : {}),
      ...(ownerUserId ? { ownerUserId } : {}),
      ...(ownerEmail ? { ownerEmail } : {}),
      ...(ownerName ? { ownerName } : {}),
    };
  }

  const sql = await ensureSavedSpecsTable();
  const [postgresExisting] = await sql<
    { saved_at: string; owner_user_id: string | null; owner_email: string | null; owner_name: string | null }[]
  >`
    SELECT saved_at, owner_user_id, owner_email, owner_name
    FROM saved_specs
    WHERE id = ${spec.id}
    LIMIT 1
  `;
  const postgresSavedAt = postgresExisting?.saved_at ?? savedAt;
  const postgresOwnerUserId = postgresExisting ? asString(postgresExisting.owner_user_id) : owner.id;
  const postgresOwnerEmail = postgresExisting ? asString(postgresExisting.owner_email) : owner.email;
  const postgresOwnerName = postgresExisting ? asString(postgresExisting.owner_name) : owner.name;

  await sql`
    INSERT INTO saved_specs (
      id, game_title, genre, status, event_count, payload_count, generated_at, saved_at, updated_at,
      owner_user_id, owner_email, owner_name, app_icon_data_url, payload
    )
    VALUES (
      ${spec.id},
      ${spec.intake.gameTitle},
      ${spec.intake.genre},
      ${status},
      ${eventCount},
      ${payloadCount},
      ${spec.generatedAt},
      ${postgresSavedAt},
      ${now},
      ${postgresOwnerUserId},
      ${postgresOwnerEmail},
      ${postgresOwnerName},
      ${appIconDataUrl},
      ${JSON.stringify(spec)}
    )
    ON CONFLICT(id) DO UPDATE SET
      game_title = excluded.game_title,
      genre = excluded.genre,
      status = excluded.status,
      event_count = excluded.event_count,
      payload_count = excluded.payload_count,
      generated_at = excluded.generated_at,
      updated_at = excluded.updated_at,
      app_icon_data_url = excluded.app_icon_data_url,
      payload = excluded.payload
  `;

  return {
    id: spec.id,
    gameTitle: spec.intake.gameTitle,
    genre: spec.intake.genre,
    status,
    eventCount,
    payloadCount,
    generatedAt: spec.generatedAt,
    savedAt: postgresSavedAt,
    updatedAt: now,
    ...(appIconDataUrl ? { appIconDataUrl } : {}),
    ...(postgresOwnerUserId ? { ownerUserId: postgresOwnerUserId } : {}),
    ...(postgresOwnerEmail ? { ownerEmail: postgresOwnerEmail } : {}),
    ...(postgresOwnerName ? { ownerName: postgresOwnerName } : {}),
  };
}

export async function syncAppUser(identity: { id: string; email: string; name: string }, initialRole: UserRole): Promise<AppUser> {
  const now = new Date().toISOString();

  if (shouldUseLocalSqlite()) {
    ensureSqliteAppUsersTable();
    let existing = sqliteJsonRows<Record<string, unknown>>(`
      SELECT id, email, name, role, created_at, updated_at
      FROM app_users
      WHERE id = ${sqliteLiteral(identity.id)}
      LIMIT 1
    `)[0];
    if (!existing) {
      existing = sqliteJsonRows<Record<string, unknown>>(`
        SELECT id, email, name, role, created_at, updated_at
        FROM app_users
        WHERE lower(email) = lower(${sqliteLiteral(identity.email)})
        LIMIT 1
      `)[0];
    }
    if (existing) {
      const role = syncedRole(userRoleSchema.catch("viewer").parse(asString(existing.role)), initialRole);
      sqliteExec(`
        UPDATE app_users
        SET id = ${sqliteLiteral(identity.id)},
          email = ${sqliteLiteral(identity.email)},
          name = ${sqliteLiteral(identity.name)},
          role = ${sqliteLiteral(role)},
          updated_at = ${sqliteLiteral(now)}
        WHERE id = ${sqliteLiteral(asString(existing.id))}
      `);
      return { ...rowToAppUser(existing), id: identity.id, email: identity.email, name: identity.name, role, updatedAt: now };
    }

    sqliteExec(`
      INSERT INTO app_users (id, email, name, role, created_at, updated_at)
      VALUES (
        ${sqliteLiteral(identity.id)},
        ${sqliteLiteral(identity.email)},
        ${sqliteLiteral(identity.name)},
        ${sqliteLiteral(initialRole)},
        ${sqliteLiteral(now)},
        ${sqliteLiteral(now)}
      )
    `);
    return { ...identity, role: initialRole, createdAt: now, updatedAt: now };
  }

  const sql = await ensureAppUsersTable();
  let [existing] = await sql<Record<string, unknown>[]>`
    SELECT id, email, name, role, created_at, updated_at
    FROM app_users
    WHERE id = ${identity.id}
    LIMIT 1
  `;
  if (!existing) {
    [existing] = await sql<Record<string, unknown>[]>`
      SELECT id, email, name, role, created_at, updated_at
      FROM app_users
      WHERE lower(email) = lower(${identity.email})
      LIMIT 1
    `;
  }
  if (existing) {
    const role = syncedRole(userRoleSchema.catch("viewer").parse(asString(existing.role)), initialRole);
    await sql`
      UPDATE app_users
      SET id = ${identity.id},
        email = ${identity.email},
        name = ${identity.name},
        role = ${role},
        updated_at = ${now}
      WHERE id = ${asString(existing.id)}
    `;
    return { ...rowToAppUser(existing), id: identity.id, email: identity.email, name: identity.name, role, updatedAt: now };
  }

  await sql`
    INSERT INTO app_users (id, email, name, role, created_at, updated_at)
    VALUES (${identity.id}, ${identity.email}, ${identity.name}, ${initialRole}, ${now}, ${now})
  `;
  return { ...identity, role: initialRole, createdAt: now, updatedAt: now };
}

export async function createInternalAppUser(input: { email: string; name: string; role: UserRole }): Promise<AppUser> {
  const email = input.email.trim().toLowerCase();
  const now = new Date().toISOString();
  const id = `pending:${email}`;

  if (shouldUseLocalSqlite()) {
    ensureSqliteAppUsersTable();
    const [existing] = sqliteJsonRows<Record<string, unknown>>(`
      SELECT id FROM app_users WHERE lower(email) = lower(${sqliteLiteral(email)}) LIMIT 1
    `);
    if (existing) throw new Error("A user with this email already exists");
    sqliteExec(`
      INSERT INTO app_users (id, email, name, role, created_at, updated_at)
      VALUES (${sqliteLiteral(id)}, ${sqliteLiteral(email)}, ${sqliteLiteral(input.name || email)}, ${sqliteLiteral(input.role)}, ${sqliteLiteral(now)}, ${sqliteLiteral(now)})
    `);
    return { id, email, name: input.name || email, role: input.role, createdAt: now, updatedAt: now };
  }

  const sql = await ensureAppUsersTable();
  const [existing] = await sql<Record<string, unknown>[]>`
    SELECT id FROM app_users WHERE lower(email) = lower(${email}) LIMIT 1
  `;
  if (existing) throw new Error("A user with this email already exists");
  await sql`
    INSERT INTO app_users (id, email, name, role, created_at, updated_at)
    VALUES (${id}, ${email}, ${input.name || email}, ${input.role}, ${now}, ${now})
  `;
  return { id, email, name: input.name || email, role: input.role, createdAt: now, updatedAt: now };
}

export async function listAppUsers(): Promise<AppUser[]> {
  if (shouldUseLocalSqlite()) {
    ensureSqliteAppUsersTable();
    const rows = sqliteJsonRows<Record<string, unknown>>(`
      SELECT id, email, name, role, created_at, updated_at
      FROM app_users
      ORDER BY email ASC
    `);
    return rows.map((row) => rowToAppUser(row));
  }

  const sql = await ensureAppUsersTable();
  const rows = await sql`
    SELECT id, email, name, role, created_at, updated_at
    FROM app_users
    ORDER BY email ASC
  `;
  return rows.map((row) => rowToAppUser(row));
}

export async function updateAppUserRole(id: string, role: UserRole): Promise<AppUser | null> {
  const now = new Date().toISOString();

  if (shouldUseLocalSqlite()) {
    ensureSqliteAppUsersTable();
    sqliteExec(`
      UPDATE app_users
      SET role = ${sqliteLiteral(role)}, updated_at = ${sqliteLiteral(now)}
      WHERE id = ${sqliteLiteral(id)}
    `);
    const row = sqliteJsonRows<Record<string, unknown>>(`
      SELECT id, email, name, role, created_at, updated_at
      FROM app_users
      WHERE id = ${sqliteLiteral(id)}
      LIMIT 1
    `)[0];
    return row ? rowToAppUser(row) : null;
  }

  const sql = await ensureAppUsersTable();
  const [row] = await sql<Record<string, unknown>[]>`
    UPDATE app_users
    SET role = ${role}, updated_at = ${now}
    WHERE id = ${id}
    RETURNING id, email, name, role, created_at, updated_at
  `;
  return row ? rowToAppUser(row) : null;
}

type PartnerDomainInput = {
  domain: string;
  enabled: boolean;
  expiresAt: string;
  allowedApps: string[];
  actorId: string;
};

function rowToPartnerDomainAccess(row: Record<string, unknown>, allowedApps: string[]): PartnerDomainAccess {
  return {
    domain: asString(row.domain),
    enabled: asString(row.enabled) === "true" || asString(row.enabled) === "1",
    expiresAt: asString(row.expires_at),
    createdBy: asString(row.created_by),
    updatedBy: asString(row.updated_by),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
    allowedApps,
  };
}

async function getPartnerDomainApps(domain: string): Promise<string[]> {
  if (shouldUseLocalSqlite()) {
    ensureSqlitePartnerAccessTables();
    return sqliteJsonRows<{ app_name: string }>(`
      SELECT app_name FROM partner_access_domain_apps
      WHERE domain = ${sqliteLiteral(domain)}
      ORDER BY app_name ASC
    `).map((row) => asString(row.app_name));
  }

  const sql = await ensurePartnerAccessTables();
  const rows = await sql<{ app_name: string }[]>`
    SELECT app_name FROM partner_access_domain_apps
    WHERE domain = ${domain}
    ORDER BY app_name ASC
  `;
  return rows.map((row) => asString(row.app_name));
}

export async function getPartnerDomainAccess(domain: string): Promise<PartnerDomainAccess | null> {
  if (shouldUseLocalSqlite()) {
    ensureSqlitePartnerAccessTables();
    const [row] = sqliteJsonRows<Record<string, unknown>>(`
      SELECT domain, enabled, expires_at, created_by, updated_by, created_at, updated_at
      FROM partner_access_domains
      WHERE domain = ${sqliteLiteral(domain)}
      LIMIT 1
    `);
    return row ? rowToPartnerDomainAccess(row, await getPartnerDomainApps(domain)) : null;
  }

  const sql = await ensurePartnerAccessTables();
  const [row] = await sql<Record<string, unknown>[]>`
    SELECT domain, enabled, expires_at, created_by, updated_by, created_at, updated_at
    FROM partner_access_domains
    WHERE domain = ${domain}
    LIMIT 1
  `;
  return row ? rowToPartnerDomainAccess(row, await getPartnerDomainApps(domain)) : null;
}

export async function listPartnerDomainAccess(): Promise<PartnerDomainAccess[]> {
  if (shouldUseLocalSqlite()) {
    ensureSqlitePartnerAccessTables();
    const rows = sqliteJsonRows<Record<string, unknown>>(`
      SELECT domain, enabled, expires_at, created_by, updated_by, created_at, updated_at
      FROM partner_access_domains
      ORDER BY domain ASC
    `);
    return Promise.all(rows.map(async (row) => rowToPartnerDomainAccess(row, await getPartnerDomainApps(asString(row.domain)))));
  }

  const sql = await ensurePartnerAccessTables();
  const rows = await sql<Record<string, unknown>[]>`
    SELECT domain, enabled, expires_at, created_by, updated_by, created_at, updated_at
    FROM partner_access_domains
    ORDER BY domain ASC
  `;
  return Promise.all(rows.map(async (row) => rowToPartnerDomainAccess(row, await getPartnerDomainApps(asString(row.domain)))));
}

export async function savePartnerDomainAccess(input: PartnerDomainInput): Promise<PartnerDomainAccess> {
  const now = new Date().toISOString();
  const allowedApps = [...new Set(input.allowedApps)].sort();

  if (shouldUseLocalSqlite()) {
    ensureSqlitePartnerAccessTables();
    const existing = getPartnerDomainAccess(input.domain);
    const existingRecord = await existing;
    sqliteExec(`
      INSERT INTO partner_access_domains (domain, enabled, expires_at, created_by, updated_by, created_at, updated_at)
      VALUES (
        ${sqliteLiteral(input.domain)},
        ${sqliteLiteral(input.enabled ? "true" : "false")},
        ${sqliteLiteral(input.expiresAt)},
        ${sqliteLiteral(existingRecord?.createdBy ?? input.actorId)},
        ${sqliteLiteral(input.actorId)},
        ${sqliteLiteral(existingRecord?.createdAt ?? now)},
        ${sqliteLiteral(now)}
      )
      ON CONFLICT(domain) DO UPDATE SET
        enabled = excluded.enabled,
        expires_at = excluded.expires_at,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at
    `);
    sqliteExec(`DELETE FROM partner_access_domain_apps WHERE domain = ${sqliteLiteral(input.domain)}`);
    for (const appName of allowedApps) {
      sqliteExec(`
        INSERT INTO partner_access_domain_apps (domain, app_name)
        VALUES (${sqliteLiteral(input.domain)}, ${sqliteLiteral(appName)})
      `);
    }
    return (await getPartnerDomainAccess(input.domain))!;
  }

  const sql = await ensurePartnerAccessTables();
  await sql.begin(async (transaction) => {
    const [existing] = await transaction<Record<string, unknown>[]>`
      SELECT created_by, created_at FROM partner_access_domains WHERE domain = ${input.domain} LIMIT 1
    `;
    await transaction`
      INSERT INTO partner_access_domains (domain, enabled, expires_at, created_by, updated_by, created_at, updated_at)
      VALUES (
        ${input.domain},
        ${input.enabled ? "true" : "false"},
        ${input.expiresAt},
        ${existing ? asString(existing.created_by) : input.actorId},
        ${input.actorId},
        ${existing ? asString(existing.created_at) : now},
        ${now}
      )
      ON CONFLICT(domain) DO UPDATE SET
        enabled = EXCLUDED.enabled,
        expires_at = EXCLUDED.expires_at,
        updated_by = EXCLUDED.updated_by,
        updated_at = EXCLUDED.updated_at
    `;
    await transaction`DELETE FROM partner_access_domain_apps WHERE domain = ${input.domain}`;
    for (const appName of allowedApps) {
      await transaction`
        INSERT INTO partner_access_domain_apps (domain, app_name)
        VALUES (${input.domain}, ${appName})
      `;
    }
  });
  return (await getPartnerDomainAccess(input.domain))!;
}

export async function deletePartnerDomainAccess(domain: string) {
  if (shouldUseLocalSqlite()) {
    ensureSqlitePartnerAccessTables();
    const existing = await getPartnerDomainAccess(domain);
    if (!existing) return false;
    sqliteExec(`
      DELETE FROM partner_access_domain_apps WHERE domain = ${sqliteLiteral(domain)};
      DELETE FROM partner_access_domains WHERE domain = ${sqliteLiteral(domain)};
    `);
    return true;
  }

  const sql = await ensurePartnerAccessTables();
  return sql.begin(async (transaction) => {
    await transaction`DELETE FROM partner_access_domain_apps WHERE domain = ${domain}`;
    const result = await transaction`DELETE FROM partner_access_domains WHERE domain = ${domain}`;
    return result.count > 0;
  });
}

export async function deleteSavedSpec(id: string) {
  if (shouldUseLocalSqlite()) {
    ensureSqliteSavedSpecsTable();
    const [result] = sqliteJsonRows<{ count: number }>(`
      DELETE FROM saved_specs
      WHERE id = ${sqliteLiteral(id)};
      SELECT changes() AS count;
    `);
    return Number(result?.count ?? 0) > 0;
  }

  const sql = await ensureSavedSpecsTable();
  const result = await sql`
    DELETE FROM saved_specs
    WHERE id = ${id}
  `;
  return result.count > 0;
}

export type TechLaunchReadinessCacheRecord = {
  cacheKey: string;
  payload: string;
  createdAt: string;
  expiresAt: string;
};

function rowToTechLaunchCacheRecord(row: Record<string, unknown>): TechLaunchReadinessCacheRecord {
  const record = {
    cacheKey: asString(row.cache_key),
    payload: asString(row.payload),
    createdAt: asString(row.created_at),
    expiresAt: asString(row.expires_at),
  };
  if(record.cacheKey.startsWith("sense:"))countSenseRead(record.payload);
  return record;
}

/** Bounded batch for immutable history merges; original blob limits apply before transfer. */
export async function getSenseHistoryBatch(keys:string[],maxBytes:number):Promise<TechLaunchReadinessCacheRecord[]> {
  if(keys.length>5)throw new Error("History read batch exceeds limit");
  if(shouldUseLocalSqlite()){
    const rows=await Promise.all(keys.map(key=>getTechLaunchReadinessCache(key,maxBytes)));
    return rows.filter((row):row is TechLaunchReadinessCacheRecord=>row!==null);
  }
  const sql=await ensureTechLaunchCacheTable();
  const rows=await sql.unsafe<Record<string,unknown>[]>(senseHistoryTransportSql.replace("cache_key=$1 LIMIT 1","cache_key=ANY($1::text[])"),[keys,maxBytes]);
  // Account for the entire received batch before enforcing the step ceiling.
  countSenseRead(rows.map(row=>asString(row.payload)).join(""));
  return rows.map(row=>{
    if(Number(row.payload_bytes)>maxBytes)throw new Error("Saved game history exceeds the safe storage limit");
    return {cacheKey:asString(row.cache_key),payload:asString(row.payload),createdAt:asString(row.created_at),expiresAt:asString(row.expires_at)};
  });
}

/** Reject oversized cache records in SQL, before transferring or parsing their payload. */
export async function getTechLaunchReadinessCache(cacheKey: string, maxBytes = 128 * 1024 * 1024, options?: { senseProgress?: boolean; senseRanking?:boolean; senseHistoryTransport?:boolean; senseHistory?:{countries:string[];start:string;end:string} }): Promise<TechLaunchReadinessCacheRecord | null> {
  const map = (row: Record<string, unknown> | undefined) => {
    if (row && Number(row.payload_bytes) > maxBytes) throw new Error("Saved scan exceeds the safe storage limit; offline migration is required before resuming.");
    const record = row ? rowToTechLaunchCacheRecord(row) : null;
    return record;
  };
  if (shouldUseLocalSqlite()) {
    ensureSqliteTechLaunchCacheTable();
    const projection = options?.senseProgress ? `json_set(json_remove(payload,'$.stores','$.receipts','$.result.games','$.result.gamePages'), '$.reportPageCount', coalesce(json_extract(payload,'$.reportPageCount'),CASE WHEN json_type(payload,'$.result')='object' THEN max(1,coalesce(json_array_length(payload,'$.result.gamePages'),0)) ELSE 0 END))` : "payload";
    const [row] = sqliteJsonRows<Record<string, unknown>>(`
      SELECT cache_key, CASE WHEN length(CAST(payload AS BLOB)) <= ${maxBytes} THEN ${projection} ELSE NULL END AS payload,
        length(CAST(payload AS BLOB)) AS payload_bytes, created_at, expires_at
      FROM tech_launch_readiness_cache WHERE cache_key = ${sqliteLiteral(cacheKey)} LIMIT 1
    `, maxBytes * 2 + 1024);
    return map(row);
  }
  const sql = await ensureTechLaunchCacheTable();
  if(options?.senseHistoryTransport){
    const [row]=await sql.unsafe<Record<string,unknown>[]>(senseHistoryTransportSql,[cacheKey,maxBytes]);
    return map(row);
  }
  if(options?.senseHistory){
    const window=options.senseHistory;
    const [row]=await sql.unsafe<Record<string,unknown>[]>(senseHistoryWindowSql,[cacheKey,maxBytes,window.countries,window.start,window.end]);
    const record=map(row);
    return record ? {...record,payload:decodeSenseHistoryTransport(record.payload)} : null;
  }
  if(options?.senseRanking){
    const [row]=await sql<Record<string,unknown>[]>`
      SELECT cache_key,CASE WHEN octet_length(payload)<=${maxBytes} THEN CASE WHEN jsonb_typeof(payload::jsonb #> '{payload,data}')='array' THEN
        jsonb_build_object('retrievedAt',payload::jsonb->'retrievedAt','payload',jsonb_build_object('meta',payload::jsonb #> '{payload,meta}',
          'data',coalesce((SELECT jsonb_agg(jsonb_build_object('app_id',r.value->'app_id','est_mobile_downloads',r.value->'est_mobile_downloads',
            'name',coalesce(r.value->'name',payload::jsonb #> ARRAY['payload','entities','app_id',r.value->>'app_id','name'])) ORDER BY r.ordinality)
            FROM jsonb_array_elements(payload::jsonb #> '{payload,data}') WITH ORDINALITY r(value,ordinality)),'[]'::jsonb)))::text
        ELSE payload END ELSE NULL END AS payload,octet_length(payload) AS payload_bytes,created_at,expires_at
      FROM tech_launch_readiness_cache WHERE cache_key=${cacheKey} LIMIT 1`;
    return map(row);
  }
  if (options?.senseProgress) {
    const [row] = await sql<Record<string, unknown>[]>`
      SELECT cache_key, CASE WHEN octet_length(payload) <= ${maxBytes} THEN
        ((payload::jsonb - 'stores' - 'receipts' - 'result') ||
          jsonb_build_object('result', CASE WHEN jsonb_typeof(payload::jsonb->'result') = 'object' THEN
            (payload::jsonb->'result') - 'games' - 'gamePages' ELSE NULL END,
            'reportPageCount', CASE WHEN jsonb_typeof(payload::jsonb->'result') = 'object' THEN
              coalesce((payload::jsonb->>'reportPageCount')::integer,greatest(1,coalesce(jsonb_array_length(payload::jsonb #> '{result,gamePages}'),0))) ELSE 0 END))::text
        ELSE NULL END AS payload, octet_length(payload) AS payload_bytes, created_at, expires_at
      FROM tech_launch_readiness_cache WHERE cache_key = ${cacheKey} LIMIT 1
    `;
    return map(row);
  }
  const [row] = await sql<Record<string, unknown>[]>`
    SELECT cache_key, CASE WHEN octet_length(payload) <= ${maxBytes} THEN payload ELSE NULL END AS payload,
      octet_length(payload) AS payload_bytes, created_at, expires_at
    FROM tech_launch_readiness_cache WHERE cache_key = ${cacheKey} LIMIT 1
  `;
  return map(row);
}

/** Project one game's saved chart in the database; never transfer the full scan checkpoint. */
export async function getSenseGameReport(cacheKeys: string[], appId: string, store: string): Promise<TechLaunchReadinessCacheRecord | null> {
  const now = new Date().toISOString();
  if (shouldUseLocalSqlite()) {
    for (const key of cacheKeys) {
      const record = await getTechLaunchReadinessCache(key, 4 * 1024 * 1024);
      if (!record || (record.expiresAt && record.expiresAt <= now)) continue;
      const report = JSON.parse(record.payload);
      const game = report.result?.games.find((g: {appId:string;store:string}) => g.appId === appId && g.store === store);
      return {...record,payload:JSON.stringify({result:{generatedAt:report.result?.generatedAt,games:game ? [game] : []}})};
    }
    return null;
  }
  const sql = await ensureTechLaunchCacheTable();
  const [row] = await sql<Record<string, unknown>[]>`
    WITH selected AS MATERIALIZED (
      SELECT cache_key, created_at, expires_at, payload FROM tech_launch_readiness_cache
      WHERE cache_key = ANY(${sql.array(cacheKeys,25)}) AND expires_at > ${now} AND octet_length(payload) <= 4194304
      ORDER BY array_position(${sql.array(cacheKeys,25)},cache_key) LIMIT 1
    ), report AS MATERIALIZED (
      SELECT cache_key, created_at, expires_at, (payload::json->'result')::jsonb AS doc FROM selected
    )
    SELECT cache_key, created_at, expires_at,
      jsonb_build_object('result', jsonb_build_object(
        'generatedAt', doc->'generatedAt',
        'games', COALESCE((SELECT jsonb_agg(game) FROM jsonb_array_elements(doc->'games') game
          WHERE game->>'appId' = ${appId} AND game->>'store' = ${store}), '[]'::jsonb)
      ))::text AS payload
    FROM report
  `;
  return row ? rowToTechLaunchCacheRecord(row) : null;
}

/** Read only saved detections, rather than transferring every evaluated game in each old report. */
export async function getSenseDetectionReports(cacheKeys: string[]): Promise<TechLaunchReadinessCacheRecord[]> {
  if (!cacheKeys.length) return [];
  if (shouldUseLocalSqlite()) {
    const records = await Promise.all(cacheKeys.map(key => getTechLaunchReadinessCache(key, 4 * 1024 * 1024)));
    return records.flatMap(record => {
      if (!record) return [];
      const report = JSON.parse(record.payload);
      if (report.status !== "completed" || !report.result) return [];
      report.result.games = report.result.games.filter((game: {classification:string;evaluation:{signal:string}}) =>
        game.classification === "included" && ["confirmed_momentum","early_warning"].includes(game.evaluation.signal));
      return [{...record,payload:JSON.stringify(report)}];
    });
  }
  const sql = await ensureTechLaunchCacheTable();
  const rows = await sql<Record<string, unknown>[]>`
    SELECT cache_key, created_at, expires_at,
      jsonb_set(doc, '{result,games}', COALESCE((
        SELECT jsonb_agg(game)
        FROM jsonb_array_elements(doc #> '{result,games}') game
        WHERE game->>'classification' = 'included'
          AND game #>> '{evaluation,signal}' IN ('confirmed_momentum','early_warning')
      ), '[]'::jsonb))::text AS payload
    FROM (
      SELECT cache_key, created_at, expires_at, payload::jsonb AS doc
      FROM tech_launch_readiness_cache WHERE cache_key = ANY(${sql.array(cacheKeys,25)}) AND octet_length(payload) <= 4194304
    ) reports
    WHERE doc->>'status' = 'completed' AND doc->'result' IS NOT NULL
  `;
  return rows.map(rowToTechLaunchCacheRecord);
}

/** Checkpoint and tiny queue metadata commit together; discovery never reads job payloads. */
export async function saveTechLaunchReadinessCache(record: TechLaunchReadinessCacheRecord & { senseJobStatus?: string; expectedSenseLease?: string; senseSummaryPayload?: string }) {
  const queueKey = /^sense:v1:[a-f0-9]{64}$/.test(record.cacheKey) && record.senseJobStatus !== undefined
    ? "sense:pending:" + record.cacheKey : null;
  const queueSql = queueKey ? (record.senseJobStatus === "running"
    ? `INSERT INTO tech_launch_readiness_cache (cache_key,payload,created_at,expires_at)
       VALUES (${sqliteLiteral(queueKey)},'',${sqliteLiteral(record.createdAt)},${sqliteLiteral(record.expiresAt)})
       ON CONFLICT(cache_key) DO UPDATE SET created_at=excluded.created_at,expires_at=excluded.expires_at`
    : `DELETE FROM tech_launch_readiness_cache WHERE cache_key=${sqliteLiteral(queueKey)}`) : "";
  const summarySql = record.senseSummaryPayload === undefined ? "" : `INSERT INTO tech_launch_readiness_cache(cache_key,payload,created_at,expires_at)
    VALUES(${sqliteLiteral(record.cacheKey+":summary")},${sqliteLiteral(record.senseSummaryPayload)},${sqliteLiteral(record.createdAt)},${sqliteLiteral(record.expiresAt)})
    ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload,created_at=excluded.created_at,expires_at=excluded.expires_at;`;
  const leaseSql = record.expectedSenseLease === undefined ? "" : `CREATE TEMP TABLE checkpoint_owner(owned INTEGER CHECK(owned=1));
    INSERT INTO checkpoint_owner SELECT COUNT(*) FROM tech_launch_readiness_cache WHERE cache_key=${sqliteLiteral(record.cacheKey+":lease")} AND payload=${sqliteLiteral(record.expectedSenseLease)} AND expires_at>${sqliteLiteral(new Date().toISOString())};`;
  if (shouldUseLocalSqlite()) {
    ensureSqliteTechLaunchCacheTable();
    sqliteExec(`.bail on
      BEGIN IMMEDIATE;
      ${leaseSql}
      INSERT INTO tech_launch_readiness_cache (cache_key, payload, created_at, expires_at)
      VALUES (
        ${sqliteLiteral(record.cacheKey)},
        ${sqliteLiteral(record.payload)},
        ${sqliteLiteral(record.createdAt)},
        ${sqliteLiteral(record.expiresAt)}
      )
      ON CONFLICT(cache_key) DO UPDATE SET
        payload = excluded.payload,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at;
      ${queueSql};
      ${summarySql}
      COMMIT;
    `);
    return;
  }

  const sql = await ensureTechLaunchCacheTable();
  const write = async (connection: postgres.Sql | postgres.TransactionSql) => {
    if (record.expectedSenseLease !== undefined) {
      const [owner] = await connection`SELECT payload FROM tech_launch_readiness_cache
        WHERE cache_key=${record.cacheKey+":lease"} AND expires_at>${new Date().toISOString()} FOR UPDATE`;
      if (owner?.payload !== record.expectedSenseLease) throw new Error("Scan lease expired; checkpoint not committed.");
    }
    await connection`
      INSERT INTO tech_launch_readiness_cache (cache_key, payload, created_at, expires_at)
      VALUES (${record.cacheKey}, ${record.payload}, ${record.createdAt}, ${record.expiresAt})
      ON CONFLICT(cache_key) DO UPDATE SET
        payload = excluded.payload,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at
    `;
    if (record.senseSummaryPayload !== undefined) await connection`
      INSERT INTO tech_launch_readiness_cache(cache_key,payload,created_at,expires_at)
      VALUES(${record.cacheKey+":summary"},${record.senseSummaryPayload},${record.createdAt},${record.expiresAt})
      ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload,created_at=excluded.created_at,expires_at=excluded.expires_at`;
    if (queueKey) {
      if (record.senseJobStatus === "running") await connection`
        INSERT INTO tech_launch_readiness_cache (cache_key,payload,created_at,expires_at)
        VALUES (${queueKey},'',${record.createdAt},${record.expiresAt})
        ON CONFLICT(cache_key) DO UPDATE SET created_at=excluded.created_at,expires_at=excluded.expires_at`;
      else await connection`DELETE FROM tech_launch_readiness_cache WHERE cache_key=${queueKey}`;
    }
  };
  if (queueKey || record.expectedSenseLease !== undefined || record.senseSummaryPayload !== undefined) await sql.begin(write);
  else await write(sql);
}

/** Atomic expiring lease for resumable Sense steps, using existing private server storage. */
export async function claimSenseLease(key: string, token: string, expiresAt: string) {
  const now = new Date().toISOString();
  if (shouldUseLocalSqlite()) {
    ensureSqliteTechLaunchCacheTable();
    const rows = sqliteJsonRows<{ cache_key: string }>(`INSERT INTO tech_launch_readiness_cache (cache_key,payload,created_at,expires_at)
      VALUES (${sqliteLiteral(key)},${sqliteLiteral(token)},${sqliteLiteral(now)},${sqliteLiteral(expiresAt)})
      ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload,created_at=excluded.created_at,expires_at=excluded.expires_at
      WHERE tech_launch_readiness_cache.expires_at <= ${sqliteLiteral(now)} RETURNING cache_key`);
    return rows.length > 0;
  }
  const sql = await ensureTechLaunchCacheTable();
  const rows = await sql`INSERT INTO tech_launch_readiness_cache (cache_key,payload,created_at,expires_at)
    VALUES (${key},${token},${now},${expiresAt}) ON CONFLICT(cache_key) DO UPDATE
    SET payload=excluded.payload,created_at=excluded.created_at,expires_at=excluded.expires_at
    WHERE tech_launch_readiness_cache.expires_at <= ${now} RETURNING cache_key`;
  return rows.length > 0;
}

export async function releaseSenseLease(key: string, token: string, cooldownMs = 0) {
  const expiry = new Date(Date.now() + cooldownMs).toISOString();
  if (shouldUseLocalSqlite()) {
    sqliteExec(`UPDATE tech_launch_readiness_cache SET expires_at=${sqliteLiteral(expiry)} WHERE cache_key=${sqliteLiteral(key)} AND payload=${sqliteLiteral(token)}`);
    return;
  }
  const sql = await ensureTechLaunchCacheTable();
  await sql`UPDATE tech_launch_readiness_cache SET expires_at=${expiry} WHERE cache_key=${key} AND payload=${token}`;
}

export type GameplayAlertSettingsRecord = GameplayAlertSettings & { updatedAt: string; updatedBy: string };

export type IncentConfigValidatorSettingsRecord = {
  appName: string;
  mediaSources: string[];
  updatedAt: string;
  updatedBy: string;
};

export type GameplayAlertStateRecord = GameplayAlertState;
export type AdMetricAlertStateRecord = AdMetricAlertState;

export type GameplayAlertQueryJobRecord = {
  evaluationKey: string;
  jobKey: string;
  filters: string;
  status: "running" | "completed" | "error";
  submittedAt: string;
  completedAt?: string;
  /** The daily current-open Slack status has been delivered for this evaluation. */
  slackStatusDeliveredAt?: string;
  error?: string;
};

function rowToGameplayAlertSettings(row: Record<string, unknown>): GameplayAlertSettingsRecord {
  let alertTargets: GameplayAlertTarget[] = [];
  try {
    const parsed = JSON.parse(asString(row.alert_targets));
    if (Array.isArray(parsed)) alertTargets = parsed as GameplayAlertTarget[];
  } catch {
    // Invalid historical configuration should not make the dashboard unavailable.
  }
  return {
    dashboardNormalThreshold: Number(row.dashboard_normal_threshold ?? 0.4),
    dashboardHardThreshold: Number(row.dashboard_hard_threshold ?? 0.7),
    dashboardMinPlayers: Number(row.dashboard_min_players ?? 100),
    dashboardExcludeTestCountries: row.dashboard_exclude_test_countries === true || row.dashboard_exclude_test_countries === 1 || row.dashboard_exclude_test_countries === "1" || row.dashboard_exclude_test_countries === "true",
    normalThreshold: Number(row.normal_threshold), hardThreshold: Number(row.hard_threshold), minPlayers: Number(row.min_players),
    excludeTestCountries: row.exclude_test_countries === undefined || row.exclude_test_countries === null
      ? true
      : row.exclude_test_countries === true || row.exclude_test_countries === 1 || row.exclude_test_countries === "1" || row.exclude_test_countries === "true",
    adMetricZScoreThreshold: Number(row.ad_metric_z_score_threshold ?? 3),
    alertTargets,
    updatedAt: asString(row.updated_at), updatedBy: asString(row.updated_by),
  };
}

function rowToIncentConfigValidatorSettings(row: Record<string, unknown>): IncentConfigValidatorSettingsRecord {
  let mediaSources: string[] = [];
  try {
    const parsed = JSON.parse(asString(row.media_sources));
    if (Array.isArray(parsed)) mediaSources = parsed.map((value) => String(value).trim().toLowerCase()).filter(Boolean);
  } catch {
    // A corrupted settings row should be visible as an empty configuration,
    // rather than breaking all Launch Signal pages.
  }
  return { appName: asString(row.app_name), mediaSources: [...new Set(mediaSources)], updatedAt: asString(row.updated_at), updatedBy: asString(row.updated_by) };
}

async function seedStacksmashIncentConfigValidatorSettings() {
  const defaultRecord: IncentConfigValidatorSettingsRecord = {
    appName: "stacksmash",
    mediaSources: defaultIncentConfigMediaSources,
    updatedAt: "2026-08-19T00:00:00.000Z",
    updatedBy: "system",
  };
  if (shouldUseLocalSqlite()) {
    ensureSqliteIncentConfigValidatorSettingsTable();
    sqliteExec(`INSERT OR IGNORE INTO incent_config_validator_settings (app_name, media_sources, updated_at, updated_by) VALUES (${sqliteLiteral(defaultRecord.appName)}, ${sqliteLiteral(JSON.stringify(defaultRecord.mediaSources))}, ${sqliteLiteral(defaultRecord.updatedAt)}, ${sqliteLiteral(defaultRecord.updatedBy)})`);
    return;
  }
  const sql = await ensureIncentConfigValidatorSettingsTable();
  await sql`INSERT INTO incent_config_validator_settings (app_name, media_sources, updated_at, updated_by) VALUES (${defaultRecord.appName}, ${JSON.stringify(defaultRecord.mediaSources)}, ${defaultRecord.updatedAt}, ${defaultRecord.updatedBy}) ON CONFLICT(app_name) DO NOTHING`;
}

export async function listIncentConfigValidatorSettings(): Promise<IncentConfigValidatorSettingsRecord[]> {
  await seedStacksmashIncentConfigValidatorSettings();
  if (shouldUseLocalSqlite()) {
    ensureSqliteIncentConfigValidatorSettingsTable();
    return sqliteJsonRows<Record<string, unknown>>("SELECT app_name, media_sources, updated_at, updated_by FROM incent_config_validator_settings ORDER BY app_name").map(rowToIncentConfigValidatorSettings);
  }
  const sql = await ensureIncentConfigValidatorSettingsTable();
  return (await sql<Record<string, unknown>[]>`SELECT app_name, media_sources, updated_at, updated_by FROM incent_config_validator_settings ORDER BY app_name`).map(rowToIncentConfigValidatorSettings);
}

export async function getIncentConfigValidatorSettings(appName: string): Promise<IncentConfigValidatorSettingsRecord | null> {
  await seedStacksmashIncentConfigValidatorSettings();
  if (shouldUseLocalSqlite()) {
    ensureSqliteIncentConfigValidatorSettingsTable();
    const [row] = sqliteJsonRows<Record<string, unknown>>(`SELECT app_name, media_sources, updated_at, updated_by FROM incent_config_validator_settings WHERE app_name = ${sqliteLiteral(appName)} LIMIT 1`);
    return row ? rowToIncentConfigValidatorSettings(row) : null;
  }
  const sql = await ensureIncentConfigValidatorSettingsTable();
  const [row] = await sql<Record<string, unknown>[]>`SELECT app_name, media_sources, updated_at, updated_by FROM incent_config_validator_settings WHERE app_name = ${appName} LIMIT 1`;
  return row ? rowToIncentConfigValidatorSettings(row) : null;
}

export async function saveIncentConfigValidatorSettings(record: IncentConfigValidatorSettingsRecord) {
  if (shouldUseLocalSqlite()) {
    ensureSqliteIncentConfigValidatorSettingsTable();
    sqliteExec(`INSERT INTO incent_config_validator_settings (app_name, media_sources, updated_at, updated_by) VALUES (${sqliteLiteral(record.appName)}, ${sqliteLiteral(JSON.stringify(record.mediaSources))}, ${sqliteLiteral(record.updatedAt)}, ${sqliteLiteral(record.updatedBy)}) ON CONFLICT(app_name) DO UPDATE SET media_sources = excluded.media_sources, updated_at = excluded.updated_at, updated_by = excluded.updated_by`);
    return;
  }
  const sql = await ensureIncentConfigValidatorSettingsTable();
  await sql`INSERT INTO incent_config_validator_settings (app_name, media_sources, updated_at, updated_by) VALUES (${record.appName}, ${JSON.stringify(record.mediaSources)}, ${record.updatedAt}, ${record.updatedBy}) ON CONFLICT(app_name) DO UPDATE SET media_sources = excluded.media_sources, updated_at = excluded.updated_at, updated_by = excluded.updated_by`;
}

function rowToGameplayAlertState(row: Record<string, unknown>): GameplayAlertStateRecord {
  return {
    alertKey: asString(row.alert_key), alertKind: asString(row.alert_kind) === "critical" ? "critical" : "daily", appName: asString(row.app_name), platform: asString(row.platform), appVersion: asString(row.app_version),
    level: Number(row.level), ...(asString(row.level_id) ? { levelId: asString(row.level_id) } : {}), ...(asString(row.layout_bank_id) ? { layoutBankId: asString(row.layout_bank_id) } : {}), ...(asString(row.layout_hash) ? { layoutHash: asString(row.layout_hash) } : {}), difficultyTier: asString(row.difficulty_tier) === "hard" ? "hard" : "normal",
    status: asString(row.status) === "pending" || asString(row.status) === "resolved" || asString(row.status) === "superseded" ? asString(row.status) as "pending" | "resolved" | "superseded" : "open", firstSeenAt: asString(row.first_seen_at),
    lastSeenAt: asString(row.last_seen_at), ...(asString(row.resolved_at) ? { resolvedAt: asString(row.resolved_at) } : {}),
    ...(asString(row.superseded_at) ? { supersededAt: asString(row.superseded_at) } : {}),
    lastFailRate: Number(row.last_fail_rate), lastReachedPlayers: Number(row.last_reached_players), threshold: Number(row.threshold),
    ...(asString(row.slack_open_delivered_at) ? { slackOpenDeliveredAt: asString(row.slack_open_delivered_at) } : {}),
    ...(asString(row.slack_pending_delivered_at) ? { slackPendingDeliveredAt: asString(row.slack_pending_delivered_at) } : {}),
    ...(asString(row.slack_resolved_delivered_at) ? { slackResolvedDeliveredAt: asString(row.slack_resolved_delivered_at) } : {}),
  };
}

function rowToAdMetricAlertState(row: Record<string, unknown>): AdMetricAlertStateRecord {
  return {
    alertKey: asString(row.alert_key), metric: asString(row.metric) === "ripg" ? "ripg" : "fipg",
    appName: asString(row.app_name), platform: asString(row.platform), appVersion: asString(row.app_version),
    cohortGroup: ["D0", "D1-D7", "D8-D29", "D30+"].includes(asString(row.cohort_group)) ? asString(row.cohort_group) as AdMetricAlertState["cohortGroup"] : "all",
    status: asString(row.status) === "resolved" ? "resolved" : "open", firstSeenAt: asString(row.first_seen_at), lastSeenAt: asString(row.last_seen_at),
    ...(asString(row.resolved_at) ? { resolvedAt: asString(row.resolved_at) } : {}), currentValue: Number(row.current_value), baselineMean: Number(row.baseline_mean), baselineStddev: Number(row.baseline_stddev), zScore: Number(row.z_score), threshold: Number(row.threshold),
    ...(asString(row.slack_open_delivered_at) ? { slackOpenDeliveredAt: asString(row.slack_open_delivered_at) } : {}),
  };
}

function rowToGameplayAlertQueryJob(row: Record<string, unknown>): GameplayAlertQueryJobRecord {
  const status = asString(row.status);
  return {
    evaluationKey: asString(row.evaluation_key), jobKey: asString(row.job_key), filters: asString(row.filters),
    status: status === "completed" || status === "error" ? status : "running",
    submittedAt: asString(row.submitted_at), ...(asString(row.completed_at) ? { completedAt: asString(row.completed_at) } : {}),
    ...(asString(row.slack_status_delivered_at) ? { slackStatusDeliveredAt: asString(row.slack_status_delivered_at) } : {}),
    ...(asString(row.error) ? { error: asString(row.error) } : {}),
  };
}

export async function getGameplayAlertSettingsRecord(): Promise<GameplayAlertSettingsRecord | null> {
  if (shouldUseLocalSqlite()) {
    ensureSqliteGameplayAlertTables();
    const [row] = sqliteJsonRows<Record<string, unknown>>(`SELECT dashboard_normal_threshold, dashboard_hard_threshold, dashboard_min_players, dashboard_exclude_test_countries, normal_threshold, hard_threshold, min_players, exclude_test_countries, ad_metric_z_score_threshold, alert_targets, updated_at, updated_by FROM gameplay_alert_settings WHERE id = 'global' LIMIT 1`);
    return row ? rowToGameplayAlertSettings(row) : null;
  }
  const sql = await ensureGameplayAlertTables();
  const [row] = await sql<Record<string, unknown>[]>`SELECT dashboard_normal_threshold, dashboard_hard_threshold, dashboard_min_players, dashboard_exclude_test_countries, normal_threshold, hard_threshold, min_players, exclude_test_countries, ad_metric_z_score_threshold, alert_targets, updated_at, updated_by FROM gameplay_alert_settings WHERE id = 'global' LIMIT 1`;
  return row ? rowToGameplayAlertSettings(row) : null;
}

export async function saveGameplayAlertSettingsRecord(record: GameplayAlertSettingsRecord) {
  if (shouldUseLocalSqlite()) {
    ensureSqliteGameplayAlertTables();
    sqliteExec(`INSERT INTO gameplay_alert_settings (id, dashboard_normal_threshold, dashboard_hard_threshold, dashboard_min_players, dashboard_exclude_test_countries, normal_threshold, hard_threshold, min_players, exclude_test_countries, ad_metric_z_score_threshold, alert_targets, updated_at, updated_by) VALUES ('global', ${record.dashboardNormalThreshold}, ${record.dashboardHardThreshold}, ${record.dashboardMinPlayers}, ${record.dashboardExcludeTestCountries ? 1 : 0}, ${record.normalThreshold}, ${record.hardThreshold}, ${record.minPlayers}, ${record.excludeTestCountries ? 1 : 0}, ${record.adMetricZScoreThreshold}, ${sqliteLiteral(JSON.stringify(record.alertTargets))}, ${sqliteLiteral(record.updatedAt)}, ${sqliteLiteral(record.updatedBy)}) ON CONFLICT(id) DO UPDATE SET dashboard_normal_threshold = excluded.dashboard_normal_threshold, dashboard_hard_threshold = excluded.dashboard_hard_threshold, dashboard_min_players = excluded.dashboard_min_players, dashboard_exclude_test_countries = excluded.dashboard_exclude_test_countries, normal_threshold = excluded.normal_threshold, hard_threshold = excluded.hard_threshold, min_players = excluded.min_players, exclude_test_countries = excluded.exclude_test_countries, ad_metric_z_score_threshold = excluded.ad_metric_z_score_threshold, alert_targets = excluded.alert_targets, updated_at = excluded.updated_at, updated_by = excluded.updated_by`);
    return;
  }
  const sql = await ensureGameplayAlertTables();
  await sql`INSERT INTO gameplay_alert_settings (id, dashboard_normal_threshold, dashboard_hard_threshold, dashboard_min_players, dashboard_exclude_test_countries, normal_threshold, hard_threshold, min_players, exclude_test_countries, ad_metric_z_score_threshold, alert_targets, updated_at, updated_by) VALUES ('global', ${record.dashboardNormalThreshold}, ${record.dashboardHardThreshold}, ${record.dashboardMinPlayers}, ${record.dashboardExcludeTestCountries}, ${record.normalThreshold}, ${record.hardThreshold}, ${record.minPlayers}, ${record.excludeTestCountries}, ${record.adMetricZScoreThreshold}, ${JSON.stringify(record.alertTargets)}, ${record.updatedAt}, ${record.updatedBy}) ON CONFLICT(id) DO UPDATE SET dashboard_normal_threshold = excluded.dashboard_normal_threshold, dashboard_hard_threshold = excluded.dashboard_hard_threshold, dashboard_min_players = excluded.dashboard_min_players, dashboard_exclude_test_countries = excluded.dashboard_exclude_test_countries, normal_threshold = excluded.normal_threshold, hard_threshold = excluded.hard_threshold, min_players = excluded.min_players, exclude_test_countries = excluded.exclude_test_countries, ad_metric_z_score_threshold = excluded.ad_metric_z_score_threshold, alert_targets = excluded.alert_targets, updated_at = excluded.updated_at, updated_by = excluded.updated_by`;
}

export async function listGameplayAlertQueryJobs(evaluationKeys: string[]): Promise<GameplayAlertQueryJobRecord[]> {
  if (!evaluationKeys.length) return [];
  if (shouldUseLocalSqlite()) {
    ensureSqliteGameplayAlertTables();
    return sqliteJsonRows<Record<string, unknown>>(`SELECT * FROM gameplay_alert_query_jobs WHERE evaluation_key IN (${evaluationKeys.map(sqliteLiteral).join(", ")})`).map(rowToGameplayAlertQueryJob);
  }
  const sql = await ensureGameplayAlertTables();
  const rows = await sql<Record<string, unknown>[]>`SELECT * FROM gameplay_alert_query_jobs WHERE evaluation_key IN ${sql(evaluationKeys)}`;
  return rows.map(rowToGameplayAlertQueryJob);
}

export async function saveGameplayAlertQueryJobRecords(records: GameplayAlertQueryJobRecord[]) {
  if (!records.length) return;
  if (shouldUseLocalSqlite()) {
    ensureSqliteGameplayAlertTables();
    for (const record of records) {
      sqliteExec(`INSERT INTO gameplay_alert_query_jobs (evaluation_key, job_key, filters, status, submitted_at, completed_at, slack_status_delivered_at, error) VALUES (${sqliteLiteral(record.evaluationKey)}, ${sqliteLiteral(record.jobKey)}, ${sqliteLiteral(record.filters)}, ${sqliteLiteral(record.status)}, ${sqliteLiteral(record.submittedAt)}, ${record.completedAt ? sqliteLiteral(record.completedAt) : "NULL"}, ${record.slackStatusDeliveredAt ? sqliteLiteral(record.slackStatusDeliveredAt) : "NULL"}, ${record.error ? sqliteLiteral(record.error) : "NULL"}) ON CONFLICT(evaluation_key) DO UPDATE SET job_key = excluded.job_key, filters = excluded.filters, status = excluded.status, submitted_at = excluded.submitted_at, completed_at = excluded.completed_at, slack_status_delivered_at = excluded.slack_status_delivered_at, error = excluded.error`);
    }
    return;
  }
  const sql = await ensureGameplayAlertTables();
  for (const record of records) {
    await sql`INSERT INTO gameplay_alert_query_jobs (evaluation_key, job_key, filters, status, submitted_at, completed_at, slack_status_delivered_at, error) VALUES (${record.evaluationKey}, ${record.jobKey}, ${record.filters}, ${record.status}, ${record.submittedAt}, ${record.completedAt ?? null}, ${record.slackStatusDeliveredAt ?? null}, ${record.error ?? null}) ON CONFLICT(evaluation_key) DO UPDATE SET job_key = excluded.job_key, filters = excluded.filters, status = excluded.status, submitted_at = excluded.submitted_at, completed_at = excluded.completed_at, slack_status_delivered_at = excluded.slack_status_delivered_at, error = excluded.error`;
  }
}

export async function markGameplayAlertQueryJobsSlackStatusDelivered(evaluationKeys: string[], deliveredAt: string) {
  if (!evaluationKeys.length) return;
  if (shouldUseLocalSqlite()) {
    ensureSqliteGameplayAlertTables();
    for (const key of evaluationKeys) sqliteExec(`UPDATE gameplay_alert_query_jobs SET slack_status_delivered_at = ${sqliteLiteral(deliveredAt)} WHERE evaluation_key = ${sqliteLiteral(key)}`);
    return;
  }
  const sql = await ensureGameplayAlertTables();
  for (const key of evaluationKeys) {
    await sql`UPDATE gameplay_alert_query_jobs SET slack_status_delivered_at = ${deliveredAt} WHERE evaluation_key = ${key}`;
  }
}

export async function listGameplayAlertStates(filters: { appName: string; platform: string; appVersion: string; alertKind?: "daily" | "critical" }): Promise<GameplayAlertStateRecord[]> {
  const alertKind = filters.alertKind ?? "daily";
  if (shouldUseLocalSqlite()) {
    ensureSqliteGameplayAlertTables();
    return sqliteJsonRows<Record<string, unknown>>(`SELECT * FROM gameplay_alert_states WHERE app_name = ${sqliteLiteral(filters.appName)} AND platform = ${sqliteLiteral(filters.platform)} AND app_version = ${sqliteLiteral(filters.appVersion)} AND alert_kind = ${sqliteLiteral(alertKind)}`).map(rowToGameplayAlertState);
  }
  const sql = await ensureGameplayAlertTables();
  const rows = await sql<Record<string, unknown>[]>`SELECT * FROM gameplay_alert_states WHERE app_name = ${filters.appName} AND platform = ${filters.platform} AND app_version = ${filters.appVersion} AND alert_kind = ${alertKind}`;
  return rows.map(rowToGameplayAlertState);
}

export async function saveGameplayAlertStateRecords(records: GameplayAlertStateRecord[]) {
  if (!records.length) return;
  if (shouldUseLocalSqlite()) {
    ensureSqliteGameplayAlertTables();
    for (const record of records) {
      sqliteExec(`INSERT INTO gameplay_alert_states (alert_key, alert_kind, app_name, platform, app_version, level, level_id, layout_bank_id, layout_hash, difficulty_tier, status, first_seen_at, last_seen_at, resolved_at, superseded_at, last_fail_rate, last_reached_players, threshold, slack_open_delivered_at, slack_pending_delivered_at, slack_resolved_delivered_at) VALUES (${sqliteLiteral(record.alertKey)}, ${sqliteLiteral(record.alertKind)}, ${sqliteLiteral(record.appName)}, ${sqliteLiteral(record.platform)}, ${sqliteLiteral(record.appVersion)}, ${record.level}, ${record.levelId ? sqliteLiteral(record.levelId) : "NULL"}, ${record.layoutBankId ? sqliteLiteral(record.layoutBankId) : "NULL"}, ${record.layoutHash ? sqliteLiteral(record.layoutHash) : "NULL"}, ${sqliteLiteral(record.difficultyTier)}, ${sqliteLiteral(record.status)}, ${sqliteLiteral(record.firstSeenAt)}, ${sqliteLiteral(record.lastSeenAt)}, ${record.resolvedAt ? sqliteLiteral(record.resolvedAt) : "NULL"}, ${record.supersededAt ? sqliteLiteral(record.supersededAt) : "NULL"}, ${record.lastFailRate}, ${record.lastReachedPlayers}, ${record.threshold}, ${record.slackOpenDeliveredAt ? sqliteLiteral(record.slackOpenDeliveredAt) : "NULL"}, ${record.slackPendingDeliveredAt ? sqliteLiteral(record.slackPendingDeliveredAt) : "NULL"}, ${record.slackResolvedDeliveredAt ? sqliteLiteral(record.slackResolvedDeliveredAt) : "NULL"}) ON CONFLICT(alert_key) DO UPDATE SET alert_kind = excluded.alert_kind, level_id = excluded.level_id, layout_bank_id = excluded.layout_bank_id, layout_hash = excluded.layout_hash, status = excluded.status, last_seen_at = excluded.last_seen_at, resolved_at = excluded.resolved_at, superseded_at = excluded.superseded_at, last_fail_rate = excluded.last_fail_rate, last_reached_players = excluded.last_reached_players, threshold = excluded.threshold, slack_open_delivered_at = excluded.slack_open_delivered_at, slack_pending_delivered_at = excluded.slack_pending_delivered_at, slack_resolved_delivered_at = excluded.slack_resolved_delivered_at`);
    }
    return;
  }
  const sql = await ensureGameplayAlertTables();
  for (const record of records) {
    await sql`INSERT INTO gameplay_alert_states (alert_key, alert_kind, app_name, platform, app_version, level, level_id, layout_bank_id, layout_hash, difficulty_tier, status, first_seen_at, last_seen_at, resolved_at, superseded_at, last_fail_rate, last_reached_players, threshold, slack_open_delivered_at, slack_pending_delivered_at, slack_resolved_delivered_at) VALUES (${record.alertKey}, ${record.alertKind}, ${record.appName}, ${record.platform}, ${record.appVersion}, ${record.level}, ${record.levelId ?? null}, ${record.layoutBankId ?? null}, ${record.layoutHash ?? null}, ${record.difficultyTier}, ${record.status}, ${record.firstSeenAt}, ${record.lastSeenAt}, ${record.resolvedAt ?? null}, ${record.supersededAt ?? null}, ${record.lastFailRate}, ${record.lastReachedPlayers}, ${record.threshold}, ${record.slackOpenDeliveredAt ?? null}, ${record.slackPendingDeliveredAt ?? null}, ${record.slackResolvedDeliveredAt ?? null}) ON CONFLICT(alert_key) DO UPDATE SET alert_kind = excluded.alert_kind, level_id = excluded.level_id, layout_bank_id = excluded.layout_bank_id, layout_hash = excluded.layout_hash, status = excluded.status, last_seen_at = excluded.last_seen_at, resolved_at = excluded.resolved_at, superseded_at = excluded.superseded_at, last_fail_rate = excluded.last_fail_rate, last_reached_players = excluded.last_reached_players, threshold = excluded.threshold, slack_open_delivered_at = excluded.slack_open_delivered_at, slack_pending_delivered_at = excluded.slack_pending_delivered_at, slack_resolved_delivered_at = excluded.slack_resolved_delivered_at`;
  }
}

export async function saveGameplayAlertEvaluationRun(input: { id: string; evaluatedAt: string; filters: string; result: string; transitionCount: number; source?: "cron" | "dashboard" | "critical" }) {
  if (shouldUseLocalSqlite()) {
    ensureSqliteGameplayAlertTables();
    sqliteExec(`INSERT INTO gameplay_alert_evaluation_runs (id, evaluated_at, filters, result, transition_count, source) VALUES (${sqliteLiteral(input.id)}, ${sqliteLiteral(input.evaluatedAt)}, ${sqliteLiteral(input.filters)}, ${sqliteLiteral(input.result)}, ${input.transitionCount}, ${sqliteLiteral(input.source ?? "cron")})`);
    return;
  }
  const sql = await ensureGameplayAlertTables();
  await sql`INSERT INTO gameplay_alert_evaluation_runs (id, evaluated_at, filters, result, transition_count, source) VALUES (${input.id}, ${input.evaluatedAt}, ${input.filters}, ${input.result}, ${input.transitionCount}, ${input.source ?? "cron"})`;
}

export async function markGameplayAlertSlackDelivered(alertKeys: string[], type: "opened" | "pending" | "resolved", deliveredAt: string) {
  if (!alertKeys.length) return;
  const column = type === "opened" ? "slack_open_delivered_at" : type === "pending" ? "slack_pending_delivered_at" : "slack_resolved_delivered_at";
  if (shouldUseLocalSqlite()) {
    ensureSqliteGameplayAlertTables();
    for (const key of alertKeys) sqliteExec(`UPDATE gameplay_alert_states SET ${column} = ${sqliteLiteral(deliveredAt)} WHERE alert_key = ${sqliteLiteral(key)}`);
    return;
  }
  const sql = await ensureGameplayAlertTables();
  for (const key of alertKeys) {
    if (type === "opened") await sql`UPDATE gameplay_alert_states SET slack_open_delivered_at = ${deliveredAt} WHERE alert_key = ${key}`;
    else if (type === "pending") await sql`UPDATE gameplay_alert_states SET slack_pending_delivered_at = ${deliveredAt} WHERE alert_key = ${key}`;
    else await sql`UPDATE gameplay_alert_states SET slack_resolved_delivered_at = ${deliveredAt} WHERE alert_key = ${key}`;
  }
}

export async function listAdMetricAlertStates(filters: { appName: string; platform: string; appVersion: string }): Promise<AdMetricAlertStateRecord[]> {
  if (shouldUseLocalSqlite()) {
    ensureSqliteGameplayAlertTables();
    return sqliteJsonRows<Record<string, unknown>>(`SELECT * FROM ad_metric_alert_states WHERE app_name = ${sqliteLiteral(filters.appName)} AND platform = ${sqliteLiteral(filters.platform)} AND app_version = ${sqliteLiteral(filters.appVersion)}`).map(rowToAdMetricAlertState);
  }
  const sql = await ensureGameplayAlertTables();
  const rows = await sql<Record<string, unknown>[]>`SELECT * FROM ad_metric_alert_states WHERE app_name = ${filters.appName} AND platform = ${filters.platform} AND app_version = ${filters.appVersion}`;
  return rows.map(rowToAdMetricAlertState);
}

export async function saveAdMetricAlertStates(records: AdMetricAlertStateRecord[]) {
  if (!records.length) return;
  if (shouldUseLocalSqlite()) {
    ensureSqliteGameplayAlertTables();
    for (const record of records) {
      sqliteExec(`INSERT INTO ad_metric_alert_states (alert_key, metric, app_name, platform, app_version, cohort_group, status, first_seen_at, last_seen_at, resolved_at, current_value, baseline_mean, baseline_stddev, z_score, threshold, slack_open_delivered_at) VALUES (${sqliteLiteral(record.alertKey)}, ${sqliteLiteral(record.metric)}, ${sqliteLiteral(record.appName)}, ${sqliteLiteral(record.platform)}, ${sqliteLiteral(record.appVersion)}, ${sqliteLiteral(record.cohortGroup)}, ${sqliteLiteral(record.status)}, ${sqliteLiteral(record.firstSeenAt)}, ${sqliteLiteral(record.lastSeenAt)}, ${record.resolvedAt ? sqliteLiteral(record.resolvedAt) : "NULL"}, ${record.currentValue}, ${record.baselineMean}, ${record.baselineStddev}, ${record.zScore}, ${record.threshold}, ${record.slackOpenDeliveredAt ? sqliteLiteral(record.slackOpenDeliveredAt) : "NULL"}) ON CONFLICT(alert_key) DO UPDATE SET cohort_group = excluded.cohort_group, status = excluded.status, last_seen_at = excluded.last_seen_at, resolved_at = excluded.resolved_at, current_value = excluded.current_value, baseline_mean = excluded.baseline_mean, baseline_stddev = excluded.baseline_stddev, z_score = excluded.z_score, threshold = excluded.threshold, slack_open_delivered_at = excluded.slack_open_delivered_at`);
    }
    return;
  }
  const sql = await ensureGameplayAlertTables();
  for (const record of records) {
    await sql`INSERT INTO ad_metric_alert_states (alert_key, metric, app_name, platform, app_version, cohort_group, status, first_seen_at, last_seen_at, resolved_at, current_value, baseline_mean, baseline_stddev, z_score, threshold, slack_open_delivered_at) VALUES (${record.alertKey}, ${record.metric}, ${record.appName}, ${record.platform}, ${record.appVersion}, ${record.cohortGroup}, ${record.status}, ${record.firstSeenAt}, ${record.lastSeenAt}, ${record.resolvedAt ?? null}, ${record.currentValue}, ${record.baselineMean}, ${record.baselineStddev}, ${record.zScore}, ${record.threshold}, ${record.slackOpenDeliveredAt ?? null}) ON CONFLICT(alert_key) DO UPDATE SET cohort_group = excluded.cohort_group, status = excluded.status, last_seen_at = excluded.last_seen_at, resolved_at = excluded.resolved_at, current_value = excluded.current_value, baseline_mean = excluded.baseline_mean, baseline_stddev = excluded.baseline_stddev, z_score = excluded.z_score, threshold = excluded.threshold, slack_open_delivered_at = excluded.slack_open_delivered_at`;
  }
}

export async function markAdMetricAlertSlackDelivered(alertKeys: string[], deliveredAt: string) {
  if (!alertKeys.length) return;
  if (shouldUseLocalSqlite()) {
    ensureSqliteGameplayAlertTables();
    for (const key of alertKeys) sqliteExec(`UPDATE ad_metric_alert_states SET slack_open_delivered_at = ${sqliteLiteral(deliveredAt)} WHERE alert_key = ${sqliteLiteral(key)}`);
    return;
  }
  const sql = await ensureGameplayAlertTables();
  for (const key of alertKeys) await sql`UPDATE ad_metric_alert_states SET slack_open_delivered_at = ${deliveredAt} WHERE alert_key = ${key}`;
}

// Refund-review jobs use a lease token so an expired worker cannot overwrite its successor.
export type RefundJobRow = { id: string; payload: string; lease_token: string | null };
function refundSqlite<T>(statement: string): T[] {
  const file = process.env.REFUND_REVIEW_SQLITE_PATH || localSqlitePath;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const output = execFileSync("sqlite3", ["-json", file], { input: `.timeout 1500\n${statement}`, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  return output.trim() ? JSON.parse(output) as T[] : [];
}
export async function ensureRefundJobs() {
  const ddl = `CREATE TABLE IF NOT EXISTS refund_review_jobs (id TEXT PRIMARY KEY, payload TEXT NOT NULL, due_at BIGINT NOT NULL, expires_at BIGINT NOT NULL, lease_until BIGINT NOT NULL DEFAULT 0, lease_token TEXT, done INTEGER NOT NULL DEFAULT 0)`;
  if (getDatabaseUrl()) { await getSql().unsafe(ddl); await getSql().unsafe("CREATE INDEX IF NOT EXISTS refund_review_due ON refund_review_jobs (done, due_at)"); }
  else refundSqlite(`${ddl}; CREATE INDEX IF NOT EXISTS refund_review_due ON refund_review_jobs (done, due_at);`);
}
export async function insertRefundJob(id: string, payload: string, now: number) {
  await ensureRefundJobs();
  const expires = now + 30 * 86400000;
  if (getDatabaseUrl()) { const rows = await getSql()`INSERT INTO refund_review_jobs (id,payload,due_at,expires_at) VALUES (${id},${payload},${now},${expires}) ON CONFLICT DO NOTHING RETURNING id`; return rows.length > 0; }
  return refundSqlite(`INSERT INTO refund_review_jobs (id,payload,due_at,expires_at) VALUES (${sqliteLiteral(id)},${sqliteLiteral(payload)},${now},${expires}) ON CONFLICT DO NOTHING RETURNING id;`).length > 0;
}
export async function getRefundJob(id: string) {
  await ensureRefundJobs();
  const now = Date.now();
  const rows = getDatabaseUrl() ? await getSql()<RefundJobRow[]>`SELECT id,payload,lease_token FROM refund_review_jobs WHERE id=${id} AND expires_at>${now}` : refundSqlite<RefundJobRow>(`SELECT id,payload,lease_token FROM refund_review_jobs WHERE id=${sqliteLiteral(id)} AND expires_at>${now};`);
  return rows[0];
}
export async function claimRefundJob(now: number, token: string): Promise<RefundJobRow | undefined> {
  await ensureRefundJobs();
  if (getDatabaseUrl()) {
    const sql = getSql();
    await sql`DELETE FROM refund_review_jobs WHERE expires_at<=${now}`;
    const rows = await sql<RefundJobRow[]>`UPDATE refund_review_jobs SET lease_token=${token}, lease_until=${now + 90000} WHERE id=(SELECT id FROM refund_review_jobs WHERE done=0 AND due_at<=${now} AND lease_until<=${now} ORDER BY due_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING id,payload,lease_token`;
    return rows[0];
  }
  return refundSqlite<RefundJobRow>(`DELETE FROM refund_review_jobs WHERE expires_at<=${now}; UPDATE refund_review_jobs SET lease_token=${sqliteLiteral(token)},lease_until=${now + 90000} WHERE id=(SELECT id FROM refund_review_jobs WHERE done=0 AND due_at<=${now} AND lease_until<=${now} ORDER BY due_at LIMIT 1) RETURNING id,payload,lease_token;`)[0];
}
export async function saveRefundJob(id: string, token: string, payload: string, due: number, done: boolean, release = true) {
  if (getDatabaseUrl()) {
    const rows = await getSql()`UPDATE refund_review_jobs SET payload=${payload},due_at=${due},done=${done ? 1 : 0},lease_until=CASE WHEN ${release} THEN 0 ELSE lease_until END,lease_token=CASE WHEN ${release} THEN NULL ELSE lease_token END WHERE id=${id} AND lease_token=${token} RETURNING id`;
    return rows.length > 0;
  }
  return refundSqlite(`UPDATE refund_review_jobs SET payload=${sqliteLiteral(payload)},due_at=${due},done=${done ? 1 : 0}${release ? ",lease_until=0,lease_token=NULL" : ""} WHERE id=${sqliteLiteral(id)} AND lease_token=${sqliteLiteral(token)} RETURNING id;`).length > 0;
}
export async function refundQueueStatus() {
  await ensureRefundJobs();
  const statement = `SELECT COUNT(CASE WHEN done=0 THEN 1 END) AS pending, COUNT(CASE WHEN done=1 AND payload LIKE '%"deliveryFailed":true%' THEN 1 END) AS delivery_failed FROM refund_review_jobs`;
  const rows = getDatabaseUrl() ? await getSql().unsafe(statement) : refundSqlite<{ pending: number; delivery_failed: number }>(statement);
  return { pending: Number(rows[0].pending), deliveryFailed: Number(rows[0].delivery_failed) };
}

/** The coarse alphabetic range uses the primary key under both C and en_US collations.
 * Keep LIKE as the exact prefix check: punctuation-only bounds are not ordered reliably. */
export async function listPendingSenseJobs(): Promise<string[]> {
  const now = new Date().toISOString();
  const prefix = "sense:pending:";
  if (shouldUseLocalSqlite()) {
    ensureSqliteTechLaunchCacheTable();
    return sqliteJsonRows<{ cache_key: string }>(`SELECT q.cache_key FROM tech_launch_readiness_cache q
      WHERE q.cache_key >= 'sense:pending' AND q.cache_key < 'sense:pendinh'
    AND q.cache_key LIKE 'sense:pending:%'
      AND q.expires_at>${sqliteLiteral(now)}
      AND NOT EXISTS (SELECT 1 FROM tech_launch_readiness_cache p
        WHERE p.cache_key=substr(q.cache_key,15)||':paused' AND p.payload='true' AND p.expires_at>${sqliteLiteral(now)})
      ORDER BY q.created_at LIMIT 10`).map(r => r.cache_key.slice(prefix.length));
  }
  const sql = await ensureTechLaunchCacheTable();
  const rows = await sql<{ cache_key: string }[]>`SELECT q.cache_key FROM tech_launch_readiness_cache q
    WHERE q.cache_key >= 'sense:pending' AND q.cache_key < 'sense:pendinh'
    AND q.cache_key LIKE 'sense:pending:%'
    AND q.expires_at>${now}
    AND NOT EXISTS (SELECT 1 FROM tech_launch_readiness_cache p
      WHERE p.cache_key=substring(q.cache_key from 15)||':paused' AND p.payload='true' AND p.expires_at>${now})
    ORDER BY q.created_at LIMIT 10`;
  return rows.map(r => r.cache_key.slice(prefix.length));
}

// Game integrations stay in the server-only application schema.
export type StoredGame = import("@/lib/game-catalog").GameInput & { createdAt: string; createdBy: string };
let gamesTableReady: Promise<void> | null = null;
async function ensureGamesTable() {
  if (!gamesTableReady) {
    gamesTableReady = (async () => {
      if (shouldUseLocalSqlite()) {
        sqliteExec(`CREATE TABLE IF NOT EXISTS game_registry (name TEXT PRIMARY KEY, app_id INTEGER NOT NULL UNIQUE, bundle_id TEXT NOT NULL UNIQUE, adjust_android TEXT NOT NULL, adjust_ios TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL)`);
      } else {
        const sql = getSql();
        await sql.begin(async transaction => {
          await transaction`CREATE TABLE IF NOT EXISTS game_registry (name TEXT PRIMARY KEY, app_id INTEGER NOT NULL UNIQUE, bundle_id TEXT NOT NULL UNIQUE, adjust_android TEXT NOT NULL, adjust_ios TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL)`;
          if (process.env.CEREBRAL_DATABASE_URL) await transaction`ALTER TABLE game_registry ENABLE ROW LEVEL SECURITY`;
        });
      }
    })().catch(error => { gamesTableReady = null; throw error; });
  }
  await gamesTableReady;
  return shouldUseLocalSqlite() ? null : getSql();
}
function rowToGame(row: Record<string, unknown>): StoredGame {
  return { name: asString(row.name), appId: Number(row.app_id), bundleId: asString(row.bundle_id), adjustAndroid: asString(row.adjust_android), adjustIos: asString(row.adjust_ios), createdAt: asString(row.created_at), createdBy: asString(row.created_by) };
}
export async function listStoredGames(): Promise<StoredGame[]> {
  if (!getDatabaseUrl() && !shouldUseLocalSqlite()) return [];
  const sql = await ensureGamesTable();
  const rows = sql ? await sql`SELECT * FROM game_registry ORDER BY name` : sqliteJsonRows<Record<string, unknown>>("SELECT * FROM game_registry ORDER BY name");
  return rows.map(rowToGame);
}
export async function insertStoredGame(game: StoredGame): Promise<void> {
  const sql = await ensureGamesTable();
  if (sql) {
    await sql`INSERT INTO game_registry (name, app_id, bundle_id, adjust_android, adjust_ios, created_at, created_by) VALUES (${game.name}, ${game.appId}, ${game.bundleId}, ${game.adjustAndroid}, ${game.adjustIos}, ${game.createdAt}, ${game.createdBy})`;
  } else {
    sqliteExec(`INSERT INTO game_registry (name, app_id, bundle_id, adjust_android, adjust_ios, created_at, created_by) VALUES (${sqliteLiteral(game.name)}, ${game.appId}, ${sqliteLiteral(game.bundleId)}, ${sqliteLiteral(game.adjustAndroid)}, ${sqliteLiteral(game.adjustIos)}, ${sqliteLiteral(game.createdAt)}, ${sqliteLiteral(game.createdBy)})`);
  }
}

export async function updateStoredGame(name: string, update: import("@/lib/game-catalog").GameUpdate): Promise<StoredGame | undefined> {
  const sql = await ensureGamesTable();
  // Preserve tokens in the UPDATE itself so a concurrent edit with blank fields
  // cannot overwrite a token another editor has just replaced.
  const rows = sql
    ? await sql`UPDATE game_registry SET app_id=${update.appId}, bundle_id=${update.bundleId},
        adjust_android=CASE WHEN ${update.clearAdjustAndroid} THEN '' WHEN ${update.adjustAndroid}<>'' THEN ${update.adjustAndroid} ELSE adjust_android END,
        adjust_ios=CASE WHEN ${update.clearAdjustIos} THEN '' WHEN ${update.adjustIos}<>'' THEN ${update.adjustIos} ELSE adjust_ios END
        WHERE name=${name} RETURNING *`
    : sqliteJsonRows<Record<string, unknown>>(`UPDATE game_registry SET app_id=${update.appId}, bundle_id=${sqliteLiteral(update.bundleId)},
        adjust_android=CASE WHEN ${update.clearAdjustAndroid ? 1 : 0} THEN '' WHEN ${sqliteLiteral(update.adjustAndroid)}<>'' THEN ${sqliteLiteral(update.adjustAndroid)} ELSE adjust_android END,
        adjust_ios=CASE WHEN ${update.clearAdjustIos ? 1 : 0} THEN '' WHEN ${sqliteLiteral(update.adjustIos)}<>'' THEN ${sqliteLiteral(update.adjustIos)} ELSE adjust_ios END
        WHERE name=${sqliteLiteral(name)} RETURNING *`);
  return rows[0] ? rowToGame(rows[0]) : undefined;
}


/** Private queue adapter. Statements and transactions are defined by the server store, never client input. */
export function senseQueueDatabase(): import("./ludios-sense-queue-store").QueueDatabase {
  const wrap=(connection:postgres.Sql | postgres.TransactionSql):import("./ludios-sense-queue-store").QueueDatabase=>({
    async query<T extends Record<string,unknown>>(statement:string,parameters:unknown[]=[],options?:{safetyControl?:boolean}):Promise<T[]>{
      const rows=await connection.unsafe<T[]>(statement,parameters as never[]);
      if(rows.length)countSenseRead(JSON.stringify(rows),!options?.safetyControl);
      return Array.from(rows);
    },
    async transaction<T>(work:(database:import("./ludios-sense-queue-store").QueueDatabase)=>Promise<T>):Promise<T>{
      if("begin" in connection)return (connection as postgres.Sql).begin(tx=>work(wrap(tx))) as Promise<T>;
      return work(wrap(connection));
    },
  });
  return wrap(getSql());
}

// One durable row contains both draft and published configuration. Revision checks
// prevent one administrator from silently overwriting another's work.
export type EventGenerationRecord = {
  revision: number;
  version: number;
  draft: import("@/lib/event-generation-config").GenerationConfig;
  published: import("@/lib/event-generation-config").GenerationConfig;
  updatedBy: string;
  updatedAt: string;
};
let eventGenerationTableReady: Promise<void> | null = null;
async function ensureEventGenerationTable() {
  const ddl = "CREATE TABLE IF NOT EXISTS event_generation_settings (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, configuration TEXT NOT NULL)";
  if (shouldUseLocalSqlite()) { sqliteExec(ddl); return; }
  if (!eventGenerationTableReady) {
    eventGenerationTableReady = getSql().begin(async transaction => {
      await transaction.unsafe(ddl);
      if (process.env.CEREBRAL_DATABASE_URL) await transaction`ALTER TABLE event_generation_settings ENABLE ROW LEVEL SECURITY`;
    }).then(() => undefined).catch(error => { eventGenerationTableReady = null; throw error; });
  }
  await eventGenerationTableReady;
}
export async function getEventGenerationRecord(): Promise<EventGenerationRecord | null> {
  await ensureEventGenerationTable();
  const rows = shouldUseLocalSqlite()
    ? sqliteJsonRows<{ configuration: string }>("SELECT configuration FROM event_generation_settings WHERE id = 'global'")
    : await getSql()<{ configuration: string }[]>`SELECT configuration FROM event_generation_settings WHERE id = 'global'`;
  return rows[0] ? JSON.parse(rows[0].configuration) as EventGenerationRecord : null;
}
export async function saveEventGenerationRecord(record: EventGenerationRecord, expectedRevision: number): Promise<boolean> {
  await ensureEventGenerationTable();
  const json = JSON.stringify(record);
  if (shouldUseLocalSqlite()) {
    // SQL goes over stdin to support large catalogs without OS argument limits.
    const statement = expectedRevision === 0
      ? `INSERT INTO event_generation_settings (id, revision, configuration) VALUES ('global', ${record.revision}, ${sqliteLiteral(json)}) ON CONFLICT(id) DO NOTHING;`
      : `UPDATE event_generation_settings SET revision = ${record.revision}, configuration = ${sqliteLiteral(json)} WHERE id = 'global' AND revision = ${expectedRevision};`;
    const output = execFileSync("sqlite3", ["-cmd", ".timeout 5000", localSqlitePath], { encoding: "utf8", input: `${statement}\nSELECT changes();`, maxBuffer: 1024 * 1024 });
    return output.trim() === "1";
  }
  const sql = getSql();
  const rows = expectedRevision === 0
    ? await sql`INSERT INTO event_generation_settings (id, revision, configuration) VALUES ('global', ${record.revision}, ${json}) ON CONFLICT(id) DO NOTHING RETURNING id`
    : await sql`UPDATE event_generation_settings SET revision = ${record.revision}, configuration = ${json} WHERE id = 'global' AND revision = ${expectedRevision} RETURNING id`;
  return rows.length === 1;
}
