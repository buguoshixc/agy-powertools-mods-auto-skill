export type SignalType = "error_fix_loop" | "user_correction" | "multi_step_workflow";

export type LessonTier = "rule" | "skill" | "memory";

export type CandidateStatus =
  | "pending"
  | "approved_rule"
  | "approved_skill"
  | "approved_memory"
  | "dismissed";

export type LessonStatus = "active" | "superseded" | "archived";

export type RuleTargetMode = "rule_file" | "agents_md_block";

export interface SpoolEvent {
  eventType: "PostToolUse" | "Stop";
  ts: string;
  conversationId: string;
  workspacePaths: string[];
  cwd: string;
  transcriptPath: string;
  lastUserInput?: string;
  toolName?: string;
  toolCallId?: string;
  stepIdx?: number;
  commandSummary?: string;
  error?: string;
  terminationReason?: string;
  fullyIdle?: boolean;
}

export interface RepoRecord {
  repoId: string;
  rootPath: string;
  displayName: string;
  lastSeenAt: string;
}

export interface IngestCursor {
  conversationId: string;
  transcriptPath: string;
  byteOffset: number;
  lastStepIndex: number;
  updatedAt: string;
}

export interface ToolEventInput {
  repoId: string;
  conversationId: string;
  stepIdx: number;
  toolName: string;
  commandSummary: string;
  isError?: boolean;
  errorSnippet?: string;
  createdAt?: string;
}

export interface ToolEventRecord {
  id: number;
  repoId: string;
  conversationId: string;
  stepIdx: number;
  toolName: string;
  commandSummary: string;
  isError: boolean;
  errorSnippet: string;
  createdAt: string;
}

export interface CandidateInput {
  repoId: string;
  conversationId: string;
  signalType: SignalType;
  recommendedTier: LessonTier;
  confidence: number;
  fingerprint: string;
  title: string;
  problemSummary: string;
  errorSignature?: string;
  resolutionSummary: string;
  draftMarkdown: string;
  evidence?: Record<string, unknown>;
}

export interface CandidateRecord {
  id: string;
  repoId: string;
  conversationId: string;
  signalType: SignalType;
  recommendedTier: LessonTier;
  confidence: number;
  fingerprint: string;
  title: string;
  problemSummary: string;
  errorSignature: string;
  resolutionSummary: string;
  draftMarkdown: string;
  evidence: Record<string, unknown>;
  status: CandidateStatus;
  occurrenceCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface CandidateDraftPatch {
  title?: string;
  problemSummary?: string;
  errorSignature?: string;
  resolutionSummary?: string;
  draftMarkdown?: string;
  recommendedTier?: LessonTier;
  confidence?: number;
  evidence?: Record<string, unknown>;
}

export interface CandidateUpsertOptions {
  now?: Date | string;
  cooldownHours?: number;
}

export interface CandidateUpsertResult {
  candidate: CandidateRecord;
  created: boolean;
  suppressed: boolean;
}

export interface LessonInput {
  id?: string;
  repoId: string;
  tier: LessonTier;
  slug?: string;
  title: string;
  problem: string;
  errorSignature?: string;
  solution: string;
  tags?: string[];
  targetPath?: string;
  sourceCandidateId?: string;
  version?: number;
  supersededBy?: string;
  status?: LessonStatus;
}

export interface LessonRecord {
  rowid: number;
  id: string;
  repoId: string;
  tier: LessonTier;
  slug: string;
  title: string;
  problem: string;
  errorSignature: string;
  solution: string;
  tags: string[];
  targetPath: string;
  contentHash: string;
  sourceCandidateId: string;
  version: number;
  supersededBy: string;
  hitCount: number;
  lastHitAt: string | null;
  status: LessonStatus;
  createdAt: string;
  updatedAt: string;
}

export interface SimilarLessonMatch {
  lesson: LessonRecord;
  similarity: number;
  reason: "exact_hash" | "error_signature" | "similar_text";
}

export interface LessonAnalytics {
  repoId: string | null;
  tierCounts: Record<LessonTier, number>;
  candidateCounts: Record<CandidateStatus, number>;
  signalCounts: Record<SignalType, number>;
  acceptanceRate: number | null;
  totalHits: number;
  topHitLessons: LessonRecord[];
  staleRuleLessons: LessonRecord[];
}

export interface LessonSearchOptions {
  repoId?: string;
  tier?: LessonTier;
  status?: LessonStatus | "all";
  limit?: number;
  includeGlobal?: boolean;
  recordHits?: boolean;
}

export interface LessonSearchResult extends LessonRecord {
  score: number;
  matchType: "fts" | "like" | "fts+like";
}

export interface LessonListOptions {
  repoId?: string;
  tier?: LessonTier;
  status?: LessonStatus | "all";
  includeGlobal?: boolean;
  limit?: number;
}

export interface AuditLogInput {
  repoId: string;
  action: string;
  targetPath?: string;
  backupPath?: string;
  detail?: Record<string, unknown>;
  createdAt?: string;
}

export interface AuditLogRecord {
  id: number;
  repoId: string;
  action: string;
  targetPath: string;
  backupPath: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface StorageStats {
  repos: number;
  ingestCursors: number;
  toolEvents: number;
  candidates: number;
  pendingCandidates: number;
  lessons: number;
  activeLessons: number;
  auditLogs: number;
}

export interface PowertoolsProviderMeta {
  id: string;
  name: string;
  protocol: string;
  baseUrl: string;
  models: string[];
}

export interface PowertoolsMetaResult {
  available: boolean;
  path: string;
  providers: PowertoolsProviderMeta[];
}
