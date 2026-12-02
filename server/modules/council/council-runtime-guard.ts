import { z } from 'zod';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from '../../common/platform';

export interface GuardSnapshot { version: 1; vector: string }
export interface GuardSelection { ids: string[]; sessionId: string; defaultModelSettings: boolean; model: string; configHash: string; scopeKind?: 'turn' | 'member-attempt' | 'workflow' }
export type GuardDatabase = Pick<PostgresJsDatabase, 'execute'>;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;

function referencedIds(value: unknown, ids: Set<string>): void {
  if (typeof value === 'string' && uuid.test(value)) ids.add(value);
  else if (Array.isArray(value)) value.forEach(item => referencedIds(item, ids));
  else if (value && typeof value === 'object') Object.values(value).forEach(item => referencedIds(item, ids));
  if (ids.size > 2000) throw new Error('RUNTIME_AUTHORITY_DEPENDENCY_LIMIT');
}

export function councilGuardIds(value: unknown): string[] {
  const ids = new Set<string>(); referencedIds(value, ids); return [...ids].sort();
}
const selectionSchema = z.object({ ids: z.array(z.uuid()).max(2000), sessionId: z.uuid(), defaultModelSettings: z.boolean(), model: z.string(), configHash: z.string(), scopeKind: z.enum(['turn', 'member-attempt', 'workflow']).optional() }).strict();
export function storedGuardSelection(value: unknown): GuardSelection | undefined {
  return value === undefined ? undefined : selectionSchema.parse(value);
}

/** Expand only selected immutable source lineage once, before freezing. Never reads dataset rows. */
export async function selectCouncilGuardDependencies(db: GuardDatabase, owner: string, selection: GuardSelection): Promise<GuardSelection> {
  const ids = new Set(selection.ids.filter(id => uuid.test(id)));
  ids.add(selection.sessionId);
  for (let depth = 0; depth <= 50; depth++) {
    const before = ids.size;
    const keys = `{${[...ids].join(',')}}`;
    const rows = await db.execute(sql`
      SELECT jsonb_build_array(source_id) AS refs FROM data_library_versions WHERE owner=${owner} AND id=ANY(${keys}::uuid[])
      UNION ALL SELECT jsonb_build_array(source_id,source_version_id,metadata->'dependencies') FROM research_dataset_versions WHERE owner=${owner} AND id=ANY(${keys}::uuid[])
      UNION ALL SELECT jsonb_build_array(parent_version_id,source,
        jsonb_path_query_array(snapshot,'$.**.libraryReferences'),snapshot->'inputRefs',snapshot->'references',
        snapshot->'resolvedReferences',snapshot->'reportReferences',snapshot->'sourceReportVersionId',
        snapshot->'teamExecutionContext'->'inputSnapshot'->'inputRefs',
        jsonb_path_query_array(snapshot,'$.teamExecutionContext.plan.work[*].inputRefs[*]'),
        jsonb_path_query_array(snapshot,'$.teamExecutionContext.members[*].sourceGrantIds[*]')) FROM research_document_versions WHERE owner=${owner} AND id=ANY(${keys}::uuid[])
      UNION ALL SELECT to_jsonb(thesis_id) FROM research_thesis_versions WHERE owner=${owner} AND id=ANY(${keys}::uuid[])
      UNION ALL SELECT to_jsonb(memory_id) FROM research_theses WHERE owner=${owner} AND id=ANY(${keys}::uuid[])
      UNION ALL SELECT to_jsonb(report_id) FROM research_memories WHERE owner=${owner} AND id=ANY(${keys}::uuid[])
      UNION ALL SELECT jsonb_build_array(session_id,research_version_id,evidence) FROM council_reports WHERE owner=${owner} AND id=ANY(${keys}::uuid[])
      UNION ALL SELECT to_jsonb(config_json->'executor'->'connectionId') FROM agent_roster_versions WHERE owner_id=${owner} AND id=ANY(${keys}::uuid[])
      UNION ALL SELECT to_jsonb(current_version_id) FROM agent_roster_profiles WHERE owner_id=${owner} AND id=ANY(${keys}::uuid[])
      UNION ALL SELECT to_jsonb(source_id) FROM team_source_grants WHERE owner_id=${owner} AND id=ANY(${keys}::uuid[])
      UNION ALL SELECT to_jsonb(agreement_id) FROM team_run_cycles WHERE owner_id=${owner} AND commission_id=ANY(${keys}::uuid[])
      UNION ALL SELECT jsonb_build_array(member_snapshots,configuration_json) FROM team_run_agreements WHERE owner_id=${owner} AND id=ANY(${keys}::uuid[])`);
    for (const row of rows) referencedIds(row.refs, ids);
    if (ids.size === before) return { ...selection, ids: [...ids].sort() };
  }
  throw new Error('RUNTIME_AUTHORITY_DEPENDENCY_LIMIT');
}

/** Existing revisions plus PostgreSQL MVCC row versions: no new DDL, no owner-wide invalidation. */
export async function readCouncilGuardSnapshot(db: GuardDatabase, owner: string, selection: GuardSelection): Promise<GuardSnapshot> {
  const keys = `{${selection.ids.join(',')}}`;
  const tables = [
    ['data_library_sources', 'owner', 'id', "jsonb_build_array(revision,enabled,deleted_at)"],
    ['data_library_versions', 'owner', 'id', 'to_jsonb(xmin::text)'],
    ['research_source_policies', 'owner', 'source_version_id', 'to_jsonb(xmin::text)'],
    ['research_dataset_versions', 'owner', 'id', 'to_jsonb(xmin::text)'],
    ['research_document_versions', 'owner', 'id', 'to_jsonb(xmin::text)'],
    ['research_thesis_versions', 'owner', 'id', 'to_jsonb(xmin::text)'],
    ['research_theses', 'owner', 'id', 'to_jsonb(xmin::text)'],
    ['research_memories', 'owner', 'id', 'to_jsonb(xmin::text)'],
    ['council_reports', 'owner', 'id', 'to_jsonb(xmin::text)'],
    ['analysis', 'owner', 'id', 'to_jsonb(xmin::text)'],
    ['deep_report', 'owner', 'id', 'to_jsonb(xmin::text)'],
    ['portfolio_analysis_runs', 'owner', 'id', 'to_jsonb(xmin::text)'],
    ['model_connections', 'owner', 'id', 'to_jsonb(xmin::text)'],
    ['agent_roster_profiles', 'owner_id', 'id', 'to_jsonb(xmin::text)'],
    ['agent_roster_versions', 'owner_id', 'id', 'to_jsonb(xmin::text)'],
    ['teams', 'owner_id', 'id', 'jsonb_build_array(scope_revision,binding_revision,status,current_version_id)'],
    ['team_account_bindings', 'owner_id', 'id', 'to_jsonb(xmin::text)'],
    ['team_source_grants', 'owner_id', 'id', 'to_jsonb(xmin::text)'],
    ['team_commissions', 'owner_id', 'id', 'jsonb_build_array(commission_revision,scope_revision,binding_revision,cancel_requested_at,state,budget_limit_revision)'],
    ['team_run_agreements', 'owner_id', 'id', 'to_jsonb(xmin::text)'],
    ['tool_connections', 'owner', 'id', 'to_jsonb(xmin::text)'],
    ['tool_catalog_versions', 'owner', 'id', 'to_jsonb(xmin::text)'],
    ['a2a_agent_connections', 'owner', 'id', 'to_jsonb(xmin::text)'],
  ];
  const vectors = tables.map(([table, ownerColumn, key, revision]) => sql`
    SELECT ${table}::text AS kind, ${sql.raw(key)}::text AS id, ${sql.raw(revision)} AS revision
    FROM ${sql.identifier(table)} WHERE ${sql.identifier(ownerColumn)}::text=${owner} AND ${sql.identifier(key)}=ANY(${keys}::uuid[])`);
  const rows = await db.execute(sql`
    WITH versions AS (${sql.join(vectors, sql` UNION ALL `)}
      UNION ALL SELECT 'session',id::text,jsonb_build_array(revision,status,deleted_at,checkpoint->'cycleId',
        CASE WHEN ${selection.scopeKind ?? 'turn'}='turn' THEN checkpoint->'nextTurn' ELSE NULL END,
        CASE WHEN ${selection.scopeKind ?? 'turn'}='turn' THEN checkpoint->'inflight'->'id' ELSE NULL END,checkpoint->'simple'->'stage')
        FROM council_sessions WHERE owner=${owner} AND id=${selection.sessionId}::uuid
      UNION ALL SELECT 'source-session',id::text,to_jsonb(deleted_at) FROM council_sessions
        WHERE owner=${owner} AND id=ANY(${keys}::uuid[]) AND id<>${selection.sessionId}::uuid
      UNION ALL SELECT 'member-attempt',id::text,jsonb_build_array(status,revision,cycle_id,member_id,turn)
        FROM council_member_attempts WHERE owner=${owner} AND session_id=${selection.sessionId}::uuid AND id=ANY(${keys}::uuid[])
      UNION ALL SELECT 'workflow-task',id::text,jsonb_build_array(state,revision,cycle_id,member_id,reviewer_member_id,
        attempts->-1->'id',attempts->-1->'state',attempts->-1->'revision')
        FROM council_research_tasks WHERE owner=${owner} AND session_id=${selection.sessionId}::uuid AND id=ANY(${keys}::uuid[])
      UNION ALL SELECT 'standing-cycle',id::text,jsonb_build_array(state,agreement_id,agreement_revision)
        FROM team_run_cycles WHERE owner_id=${owner} AND commission_id=ANY(${keys}::uuid[])
      UNION ALL SELECT 'model-capability',connection_id||':'||model,to_jsonb(xmin::text)
        FROM agent_model_capabilities WHERE owner=${owner} AND model=${selection.model} AND config_hash=${selection.configHash}
          AND (connection_id=ANY(${keys}::text[]) OR (${selection.defaultModelSettings} AND connection_id=''))
      UNION ALL SELECT 'default-model-settings',owner::text,to_jsonb(xmin::text) FROM user_api_settings
        WHERE ${selection.defaultModelSettings} AND owner::text=${owner})
    SELECT (SELECT jsonb_agg(jsonb_build_array(kind,id,revision) ORDER BY kind,id)::text FROM versions) AS scope,
      EXISTS (SELECT 1 FROM council_sessions WHERE owner=${owner} AND id=${selection.sessionId}::uuid AND status='running' AND deleted_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM research_source_policies WHERE owner=${owner} AND source_version_id=ANY(${keys}::uuid[])
        AND retention_until<=clock_timestamp())
      AND NOT EXISTS (SELECT 1 FROM research_dataset_versions WHERE owner=${owner} AND id=ANY(${keys}::uuid[])
        AND (metadata->'license'->>'retentionUntil')::timestamptz<=clock_timestamp()) AS valid`);
  const row = rows[0];
  if (!row || row.valid !== true) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
  return { version: 1, vector: String(row.scope) };
}

const snapshotSchema = z.object({ version: z.literal(1), vector: z.string() }).strict();
export function storedGuardSnapshot(value: unknown): GuardSnapshot | undefined {
  if (value === undefined) return undefined;
  return snapshotSchema.parse(value);
}

/** Compare against a persisted, frozen authority; never rebase a running task after revocation. */
export class CouncilRuntimeGuard {
  private initialized = false;
  private readonly checkedDescriptors = new Set<string>();
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly read: () => Promise<GuardSnapshot>,
    private readonly deep: (descriptor?: string, settlement?: boolean) => Promise<void>,
    private readonly expiresAt: number, private readonly baseline?: GuardSnapshot) {}

  verify(descriptor?: string, settlement = false): Promise<void> {
    const next = this.tail.then(() => this.check(descriptor, settlement));
    this.tail = next.catch(() => {});
    return next;
  }

  private async check(descriptor?: string, settlement = false): Promise<void> {
    if (Date.now() >= this.expiresAt) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
    if (!this.baseline) throw new Error('RUNTIME_LEGACY_AUTHORITY_REAUTH_REQUIRED');
    const current = await this.read();
    if (JSON.stringify(current) !== JSON.stringify(this.baseline)) {
      // Preserve the established precise denial (e.g. corrupted dataset); a passing deep check cannot rebase authority.
      await this.deep(descriptor, settlement);
      throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
    }
    if (settlement || !this.initialized || descriptor && !this.checkedDescriptors.has(descriptor)) {
      await this.deep(descriptor, settlement);
      const after = await this.read();
      if (JSON.stringify(current) !== JSON.stringify(after)) throw new Error('RUNTIME_SOURCE_OR_SCOPE_CHANGED');
      this.initialized = true;
      if (descriptor) this.checkedDescriptors.add(descriptor);
    }
  }
}
