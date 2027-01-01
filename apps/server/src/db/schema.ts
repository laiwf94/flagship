import type { Flag, LifecycleStage, Segment } from '@flagship/core';
import type { ColumnType, Generated } from 'kysely';

type CreatedAt = ColumnType<Date, never, never>;
type UpdatedAt = ColumnType<Date, never, Date>;
type Json<T> = ColumnType<T, string, string>;

export type Role = 'viewer' | 'editor' | 'admin';
/** Roles that can be required for direct writes to an environment; every write already needs editor. */
export type WriteRole = 'editor' | 'admin';
export type KeyKind = 'server' | 'client';
export type ScheduleStatus = 'pending' | 'applied' | 'failed' | 'cancelled';
export type RolloutStatus =
  'active' | 'paused' | 'completed' | 'cancelled' | 'failed' | 'rolled_back';
/** Who paused a plan: a person, the kill switch, an edit to the targeted serve, or a guard metric. */
export type PausedReason = 'manual' | 'kill_switch' | 'edited' | 'guard';
export type ExperimentStatus = 'running' | 'stopped';

export interface UsersTable {
  id: Generated<string>;
  email: string;
  name: string;
  password_hash: string;
  role: Role;
  disabled_at: Date | null;
  created_at: CreatedAt;
  /** Set for users who sign in through OIDC: the provider and its subject. */
  oidc_issuer: Generated<string | null>;
  oidc_subject: Generated<string | null>;
}

export interface OidcLoginsTable {
  /** SHA-256 of the state parameter, which the browser also holds in a cookie. */
  state_hash: Buffer;
  /** PKCE verifier, sent with the code to the token endpoint. */
  code_verifier: string;
  nonce: string;
  /** Same-site path to return to after sign-in. */
  next: string;
  expires_at: Date;
}

/** A role granted in one project; the higher of it and the user's own role applies there. */
export interface ProjectRolesTable {
  project_id: string;
  user_id: string;
  role: Role;
  granted_by: string | null;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, Date>;
}

export interface SessionsTable {
  token_hash: Buffer;
  user_id: string;
  csrf_token: string;
  // Written from the app clock so expiry is computed against one time source.
  created_at: ColumnType<Date, Date, never>;
  last_seen_at: Date;
  expires_at: Date;
}

export interface ProjectsTable {
  id: Generated<string>;
  key: string;
  name: string;
  created_at: CreatedAt;
}

export interface EnvironmentsTable {
  id: Generated<string>;
  project_id: string;
  key: string;
  name: string;
  ruleset_version: Generated<number>;
  /** Approvals a change request needs here; above zero, direct targeting edits are refused. */
  required_approvals: Generated<number>;
  /** Every change here must give a reason. */
  require_reason: Generated<boolean>;
  /** Every change here must give a ticket link. */
  require_link: Generated<boolean>;
  /** The least role that may change this environment directly; others propose change requests. */
  write_role: Generated<WriteRole>;
  created_at: CreatedAt;
}

export interface ApiKeysTable {
  id: Generated<string>;
  environment_id: string;
  kind: KeyKind;
  name: string;
  display_prefix: string;
  key_hash: Buffer;
  created_by: string | null;
  created_at: CreatedAt;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

export interface ApiTokensTable {
  id: Generated<string>;
  user_id: string;
  name: string;
  display_prefix: string;
  token_hash: Buffer;
  scopes: string[];
  project_id: string | null;
  /** Null means every environment of the project (or of every project). */
  environment_ids: string[] | null;
  // Written from the app clock so expiry is computed against one time source.
  created_at: ColumnType<Date, Date, never>;
  expires_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

export interface FlagsTable {
  id: Generated<string>;
  project_id: string;
  key: string;
  name: string;
  description: string;
  type: 'boolean' | 'string' | 'number' | 'json';
  variants: Json<Flag['variants']>;
  salt: string;
  client_side: boolean;
  version: Generated<number>;
  archived_at: Date | null;
  /** Set while flags-as-code manages the flag; see ManagedBy. */
  managed_by: ColumnType<ManagedBy | null, string | null | undefined, string | null>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

/** Which flags file manages a flag, and the versions its last apply left. */
export interface ManagedBy {
  /** What the file calls itself, e.g. "github.com/acme/web/flags.yaml". */
  source: string;
  /** The flag's metadata version after the last apply. */
  metadataVersion: number;
  /** Targeting version per environment key after the last apply, for the environments the file manages. */
  environments: Record<string, number>;
  appliedAt: string;
  appliedBy: string;
}

export interface FlagConfigsTable {
  flag_id: string;
  environment_id: string;
  enabled: boolean;
  off_variant: string;
  prerequisites: Json<Flag['prerequisites']>;
  rules: Json<Flag['rules']>;
  fallthrough: Json<Flag['fallthrough']>;
  /** Targeting version in this environment; flags.version covers metadata. */
  version: Generated<number>;
  updated_at: UpdatedAt;
  /** The stage the nightly lifecycle check last saw; null until it has run. */
  lifecycle_stage: ColumnType<LifecycleStage | null, never, LifecycleStage>;
  lifecycle_checked_at: ColumnType<Date | null, never, Date>;
}

export interface SegmentsTable {
  id: Generated<string>;
  environment_id: string;
  key: string;
  name: string;
  description: string;
  /** The kind of context whose keys `included` and `excluded` hold. */
  context_kind: Generated<string>;
  included: Json<string[]>;
  excluded: Json<string[]>;
  rules: Json<Segment['rules']>;
  /** SHA-256 of the membership file in segment_files whose keys are included too. */
  member_file: string | null;
  version: Generated<number>;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

/** A membership file (see bigsegment.ts in @flagship/core), stored once per environment. */
export interface SegmentFilesTable {
  environment_id: string;
  sha256: string;
  body: Buffer;
  /** Distinct member hashes in the file. */
  keys: number;
  created_at: CreatedAt;
}

/** A flag's settings, its targeting in one environment, or a segment. */
export type SnapshotKind = 'flag' | 'targeting' | 'segment';

export interface AuditLogTable {
  id: Generated<number>;
  project_id: string | null;
  environment_id: string | null;
  actor_id: string | null;
  actor_name: string;
  action: string;
  target_type: string;
  target_key: string;
  before: Json<unknown> | null;
  after: Json<unknown> | null;
  /** Why the change was made, as its author gave it. */
  reason: string | null;
  /** A ticket or incident link the author gave. */
  link: string | null;
  /** What `before` and `after` hold in full, on entries that changed something live. */
  snapshot: SnapshotKind | null;
  /** Generated from action, target, actor, reason and link; never written. */
  search: ColumnType<string, never, never>;
  /** The writing transaction's id (xid8, as text); null on entries from before the event bus. */
  tx: ColumnType<string | null, never, never>;
  /** Position in the audit chain, set by the `audit.chain` consumer after commit. */
  chain_seq: ColumnType<number | null, never, number>;
  /** The previous entry's hash (zeros before the first). */
  chain_prev: ColumnType<string | null, never, string>;
  /** SHA-256 over the entry and `chain_prev`, hex. */
  chain_hash: ColumnType<string | null, never, string>;
  created_at: CreatedAt;
}

/** The audit chain's head: one row. */
export interface AuditChainTable {
  id: number;
  seq: number;
  hash: string;
  updated_at: ColumnType<Date, never, Date>;
}

export interface AuditCheckpointsTable {
  /** The UTC day, as YYYY-MM-DD. */
  day: ColumnType<string, string, never>;
  seq: number;
  hash: string;
  key_id: string;
  signature: string;
  created_at: CreatedAt;
}

export interface EventConsumersTable {
  name: string;
  /** Position: the last event handled, as (transaction id, audit entry id). */
  tx: string;
  audit_id: number;
  updated_at: UpdatedAt;
}

export interface RulesetChangesTable {
  environment_id: string;
  version: number;
  kind: 'flag' | 'segment';
  key: string;
  value: Json<unknown> | null;
  checksum: string | null;
  created_at: CreatedAt;
}

export interface RulesetSnapshotsTable {
  environment_id: string;
  version: number;
  checksum: string;
  gzip: Buffer;
  brotli: Buffer;
  created_at: CreatedAt;
}

export interface RulesetDeltasTable {
  environment_id: string;
  version: number;
  base: number;
  checksum: string;
  gzip: Buffer;
  brotli: Buffer;
  created_at: CreatedAt;
}

export interface ScheduledChangesTable {
  id: Generated<string>;
  flag_id: string;
  environment_id: string;
  run_at: Date;
  change: Json<unknown>;
  status: Generated<ScheduleStatus>;
  error: string | null;
  created_by: string | null;
  created_by_name: string;
  created_at: CreatedAt;
  finished_at: Date | null;
}

export interface RolloutPlansTable {
  id: Generated<string>;
  flag_id: string;
  environment_id: string;
  plan: Json<unknown>;
  status: Generated<RolloutStatus>;
  /** Index of the step applied last. */
  step: Generated<number>;
  /** When the next step is due; set exactly when the plan is active. */
  next_at: Date | null;
  paused_reason: PausedReason | null;
  error: string | null;
  created_by: string | null;
  created_by_name: string;
  created_at: ColumnType<Date, Date | undefined, never>;
  /** Written from the app clock, like next_at, so holds are measured against one time source. */
  updated_at: ColumnType<Date, Date, Date>;
  finished_at: Date | null;
  /** Guards judge contexts first exposed from this time on. */
  guard_from: Date;
  guard_checked_at: ColumnType<Date | null, never, Date | null>;
  /** The values that paused or rolled back the plan. */
  guard_breach: Json<unknown> | null;
}

export interface ExperimentsTable {
  id: Generated<string>;
  project_id: string;
  environment_id: string;
  flag_id: string;
  key: string;
  name: string;
  hypothesis: Generated<string>;
  /** The serve the experiment reads: 'fallthrough' or { rule }. */
  target: Json<unknown>;
  /** The split at the target when the experiment started: the weights the SRM check expects. */
  allocation: Json<unknown>;
  control: string;
  metrics: Json<unknown>;
  status: Generated<ExperimentStatus>;
  started_at: Date;
  stopped_at: Date | null;
  stopped_reason: string | null;
  created_by: string | null;
  created_by_name: string;
  created_at: ColumnType<Date, Date | undefined, never>;
  updated_at: ColumnType<Date, Date, Date>;
}

export interface ExposureCountsTable {
  environment_id: string;
  flag_key: string;
  variant: string;
  hour: Date;
  count: number;
}

export interface ExperimentExposuresTable {
  environment_id: string;
  flag_key: string;
  context_key: string;
  /** The variant the context was first served, which its conversions count towards. */
  variant: string;
  first_at: Date;
}

export interface ConversionEventsTable {
  environment_id: string;
  /** Chosen by the SDK, so a retried batch is stored once. */
  id: string;
  event_key: string;
  context_key: string;
  value: number | null;
  occurred_at: Date;
  received_at: Date;
}

export interface ExperimentRollupDirtyTable {
  id: Generated<number>;
  environment_id: string;
  flag_key: string;
  /** A cohort hour to recompute: the UTC hour of first exposures. */
  hour: Date;
}

export interface ExperimentRollupPendingTable {
  id: Generated<number>;
  environment_id: string;
  /** A context with new conversions, not yet resolved to the cohort hours they count in. */
  context_key: string;
  first_occurred_at: Date;
  last_occurred_at: Date;
}

export interface ExperimentRollupExposuresTable {
  environment_id: string;
  flag_key: string;
  hour: Date;
  variant: string;
  /** Contexts first exposed to this variant in this hour. */
  contexts: number;
}

export interface ExperimentRollupConversionsTable {
  environment_id: string;
  flag_key: string;
  event_key: string;
  hour: Date;
  variant: string;
  /** Of the hour's contexts on this variant, how many converted inside the window. */
  converted: number;
  conversions: number;
  /** Sum over converted contexts of their summed values. */
  value_sum: number;
  /** Sum over converted contexts of the square of their summed values. */
  value_squares: number;
  /** Sum over converted contexts of the square of their conversion counts. */
  conversion_squares: number;
}

export interface FlagEvaluationsTable {
  environment_id: string;
  flag_key: string;
  /** Start of the latest hour with an exposure, as the SDKs reported it. */
  last_evaluated_at: Date;
}

export interface LoginAttemptsTable {
  scope: 'email' | 'ip';
  key: string;
  /** Attempts inside the current window, oldest first, at most the scope's limit. */
  attempts: Date[];
  last_at: Date;
  /** Whether the most recent attempt was allowed; read back by the upsert. */
  allowed: Generated<boolean>;
}

export type ChangeRequestStatus = 'open' | 'applied' | 'closed';
export type ReviewDecision = 'comment' | 'approve' | 'request_changes';

export interface ChangeRequestsTable {
  id: Generated<string>;
  project_id: string;
  environment_id: string;
  /** The flag whose targeting this proposes; null for a segment request. */
  flag_id: string | null;
  /** The segment this proposes; null for a flag request. */
  segment_key: string | null;
  title: string;
  description: string;
  /** Version of the target that `base` was read at; 0 for a segment that didn't exist. */
  base_version: number;
  base: Json<unknown>;
  proposed: Json<unknown>;
  revision: Generated<number>;
  status: Generated<ChangeRequestStatus>;
  author_id: string | null;
  author_name: string;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
  finished_at: Date | null;
  finished_by_name: string | null;
  /** The reason the author proposed it with; the apply is recorded with it. */
  reason: string | null;
  link: string | null;
}

export interface ChangeRequestReviewsTable {
  id: Generated<number>;
  change_request_id: string;
  revision: number;
  reviewer_id: string | null;
  reviewer_name: string;
  decision: ReviewDecision;
  body: string;
  created_at: CreatedAt;
}

export interface WebhooksTable {
  id: string;
  project_id: string;
  environment_id: string | null;
  name: string;
  url: string;
  /** Action patterns: `*`, an exact action, or a prefix such as `flag.*`. */
  events: string[];
  enabled: Generated<boolean>;
  /** Which FLAGSHIP_SECRET_KEY sealed `secret` and `previous_secret`. */
  secret_key_id: string;
  secret: Buffer;
  previous_secret: Buffer | null;
  previous_secret_expires_at: Date | null;
  created_by: string | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export type WebhookDeliveryStatus = 'pending' | 'succeeded' | 'failed';

export interface WebhookDeliveriesTable {
  id: Generated<string>;
  webhook_id: string;
  /** The audit entry (event) delivered. */
  event_id: number;
  event_type: string;
  payload: Json<unknown>;
  status: Generated<WebhookDeliveryStatus>;
  attempts: Generated<number>;
  /** When the next attempt is due; while one runs, when its lease runs out. */
  next_attempt_at: Date;
  give_up_at: Date;
  last_attempt_at: Date | null;
  last_status: number | null;
  last_error: string | null;
  created_at: CreatedAt;
  completed_at: Date | null;
  /** The delivery this one replays, while that one is kept. */
  replay_of: string | null;
}

export interface WebhookAttemptsTable {
  delivery_id: string;
  attempt: number;
  started_at: Date;
  duration_ms: number;
  /** HTTP status, or null when no response arrived. */
  status: number | null;
  error: string | null;
  /** The start of the response body. */
  response: string | null;
  response_truncated: Generated<boolean>;
}

/** One branch of one repository as `flagship scan` last uploaded it. */
export interface CodeReferenceBranchesTable {
  id: Generated<string>;
  project_id: string;
  repository: string;
  branch: string;
  commit_sha: string | null;
  /** Link to a line, with {commit}, {branch}, {path} and {line} placeholders. */
  url_template: string | null;
  files_scanned: number;
  scanned_at: ColumnType<Date, Date | undefined, Date>;
  uploaded_by: string;
}

/** A run of lines around one or more references, with line numbers counted from 1. */
export interface CodeHunk {
  path: string;
  /** The line number of lines[0]; lines is empty when the scan sent no source. */
  startLine: number;
  lines: string[];
  /** The lines that reference the flag. */
  matchLines: number[];
}

export interface CodeReferencesTable {
  branch_id: string;
  project_id: string;
  flag_key: string;
  /** Every reference found, which may be more than the hunks kept. */
  count: number;
  hunks: Json<CodeHunk[]>;
}

export interface SdkInstancesTable {
  environment_id: string;
  instance_id: string;
  key_kind: KeyKind;
  sdk: string;
  sdk_version: string;
  runtime: string | null;
  connection: 'stream' | 'poll';
  /** The ruleset version the instance evaluates with; NULL before its first. */
  ruleset_version: number | null;
  started_at: Date;
  first_seen_at: Date;
  last_seen_at: Date;
}

/** One attribute of one kind of context that SDKs reported evaluating in an environment. */
export interface ContextAttributesTable {
  environment_id: string;
  kind: string;
  name: string;
  /** Every type seen: string, number, boolean or list. */
  types: string[];
  /** Up to 10 distinct values, oldest first; always empty for a private attribute. */
  samples: Json<(string | number | boolean)[]>;
  private: boolean;
  first_seen_at: Date;
  last_seen_at: Date;
}

export interface Database {
  users: UsersTable;
  sessions: SessionsTable;
  projects: ProjectsTable;
  environments: EnvironmentsTable;
  api_keys: ApiKeysTable;
  api_tokens: ApiTokensTable;
  flags: FlagsTable;
  flag_configs: FlagConfigsTable;
  segments: SegmentsTable;
  segment_files: SegmentFilesTable;
  audit_log: AuditLogTable;
  audit_chain: AuditChainTable;
  audit_checkpoints: AuditCheckpointsTable;
  event_consumers: EventConsumersTable;
  ruleset_changes: RulesetChangesTable;
  ruleset_snapshots: RulesetSnapshotsTable;
  ruleset_deltas: RulesetDeltasTable;
  scheduled_changes: ScheduledChangesTable;
  rollout_plans: RolloutPlansTable;
  experiments: ExperimentsTable;
  exposure_counts: ExposureCountsTable;
  flag_evaluations: FlagEvaluationsTable;
  experiment_exposures: ExperimentExposuresTable;
  conversion_events: ConversionEventsTable;
  experiment_rollup_dirty: ExperimentRollupDirtyTable;
  experiment_rollup_pending: ExperimentRollupPendingTable;
  experiment_rollup_exposures: ExperimentRollupExposuresTable;
  experiment_rollup_conversions: ExperimentRollupConversionsTable;
  login_attempts: LoginAttemptsTable;
  oidc_logins: OidcLoginsTable;
  project_roles: ProjectRolesTable;
  change_requests: ChangeRequestsTable;
  change_request_reviews: ChangeRequestReviewsTable;
  webhooks: WebhooksTable;
  webhook_deliveries: WebhookDeliveriesTable;
  webhook_attempts: WebhookAttemptsTable;
  code_reference_branches: CodeReferenceBranchesTable;
  code_references: CodeReferencesTable;
  sdk_instances: SdkInstancesTable;
  context_attributes: ContextAttributesTable;
}
