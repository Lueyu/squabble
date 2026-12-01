/**
 * Library search within an authorization scope (KNOWN_ISSUES D3).
 *
 * The bug: search joined only each source's `latestVersionId` and filtered the
 * granted versions afterwards, so a team member authorized to read an older
 * version could not retrieve it once the source was re-synced. The post-filter
 * also ran after `LIMIT`, which made `truncated` describe the wrong set.
 *
 * These cases pin the scope down inside the query: exact versions, a data
 * cutoff, and the "latest only" team path.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { eq } from 'drizzle-orm';
import { DataLibraryService } from './data-library.service';
import { dataLibraryVersions } from '../../database/data-library.schema';
import { modelConnections } from '../../database/model-connections.schema';
import { llmBudgetSettings } from '../../database/llm-budget.schema';
import { councilSessions } from '../../database/council.schema';
import { councilResearchTasks } from '../../database/research-workflow.schema';
import { teamCommissions } from '../../database/teams.schema';
import { paperAccounts } from '../../database/schema';
import { AgentRosterService } from '../agent-roster/agent-roster.service';
import { ResearchToolsService } from '../research-tools/research-tools.service';
import { TeamStore } from '../teams/team-store';
import { TeamsService } from '../teams/teams.service';
import { TeamVersionService } from '../teams/team-version.service';
import { TeamCommissionService, commissionContext } from '../teams/team-commission.service';
import { TeamSourceAccessService } from '../teams/team-source-access.service';
import { TeamRuntimeAdapter } from '../teams/team-runtime-adapter';
import { TeamCommissionWorker } from '../teams/team-commission.worker';
import { CouncilWorkflowStore } from '../council/council.workflow-store';
import { newCheckpoint } from '../council/council.dialogue';
import { teamCouncilMembers } from '../council/council.team';
import { normalizeBuilderConfig } from '../paper-trading/agent-builder.rules';
import type { CouncilService } from '../council/council.service';
import type { ResearchToolScope } from '../../../shared/research-tools.interface';
import type { TeamSemanticConfig, TeamWorkItem } from '../../../shared/team-workspace.interface';

const databaseUrl = process.env.DATA_LIBRARY_TEST_DATABASE_URL ?? process.env.RESEARCH_TEST_DATABASE_URL;

test('an authorized older version stays searchable after a re-sync', { skip: !databaseUrl }, async () => {
  const namespace = `library_scope_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
  const client = postgres(databaseUrl!, { max: 3, onnotice: () => {}, connection: { search_path: namespace } });
  const owner = randomUUID();
  try {
    await admin.unsafe(`CREATE SCHEMA ${namespace}`);
    await client.unsafe(readFileSync('scripts/db/50_data_library.sql', 'utf8'));
    await client.unsafe(readFileSync('scripts/db/51_browser_sources.sql', 'utf8'));
    const service = new DataLibraryService(drizzle(client));

    // First version mentions the metric a reader will later ask about.
    const page = await service.create(owner, { kind: 'page', title: '年度报告', text: '经营现金流同比改善，资本开支下降。' });
    const firstVersionId = page.latestVersionId!;

    // A re-sync creates a newer version whose text no longer mentions it.
    await service.update(owner, page.id, { text: '公司公告：董事会换届。' });
    const detail = await service.detail(owner, page.id);
    assert.notEqual(detail.source.latestVersionId, firstVersionId, 'the re-sync must create a new current version');

    // Unscoped search follows the current version, as before.
    const current = await service.search(owner, { query: '现金流' });
    assert.equal(current.items.length, 0, 'the current version no longer mentions the metric');

    // A grant pinned to the older version still finds it.
    const scoped = await service.search(owner, { query: '现金流' }, {
      scope: { versionIds: [firstVersionId] },
    });
    assert.equal(scoped.items.length, 1, 'the authorized older version must remain reachable');
    assert.equal(scoped.items[0].versionId, firstVersionId);

    // An empty authorization set means "nothing granted", never "unrestricted".
    const none = await service.search(owner, { query: '现金流' }, { scope: { versionIds: [] } });
    assert.equal(none.items.length, 0);

    // A version outside the grant is not reachable even when it matches.
    const latestVersionId = detail.source.latestVersionId!;
    const outside = await service.search(owner, { query: '现金流' }, {
      scope: { versionIds: [latestVersionId] },
    });
    assert.equal(outside.items.length, 0, 'scope must not fall back to other versions');
  } finally {
    await client.end();
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
    await admin.end();
  }
});

test('a data cutoff excludes versions observed after the team snapshot', { skip: !databaseUrl }, async () => {
  const namespace = `library_cutoff_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
  const client = postgres(databaseUrl!, { max: 3, onnotice: () => {}, connection: { search_path: namespace } });
  const owner = randomUUID();
  try {
    await admin.unsafe(`CREATE SCHEMA ${namespace}`);
    await client.unsafe(readFileSync('scripts/db/50_data_library.sql', 'utf8'));
    await client.unsafe(readFileSync('scripts/db/51_browser_sources.sql', 'utf8'));
    const service = new DataLibraryService(drizzle(client));

    const page = await service.create(owner, { kind: 'page', title: '中期报告', text: '毛利率提升，现金流稳定。' });
    const versionId = page.latestVersionId!;
    const version = await service.version(owner, page.id, versionId);

    // A cutoff before the observation must exclude it; one after must include it.
    const before = new Date(Date.parse(version.observedAt) - 60_000);
    const after = new Date(Date.parse(version.observedAt) + 60_000);
    const excluded = await service.search(owner, { query: '毛利率' }, {
      scope: { versionIds: [versionId], observedThrough: before },
    });
    assert.equal(excluded.items.length, 0, 'a version observed after the cutoff is not authorized');

    const included = await service.search(owner, { query: '毛利率' }, {
      scope: { versionIds: [versionId], observedThrough: after },
    });
    assert.equal(included.items.length, 1, 'a version observed before the cutoff is authorized');
  } finally {
    await client.end();
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
    await admin.end();
  }
});

test('limit and truncated describe the authorized set, not a post-filtered subset', { skip: !databaseUrl }, async () => {
  const namespace = `library_limit_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
  const client = postgres(databaseUrl!, { max: 3, onnotice: () => {}, connection: { search_path: namespace } });
  const owner = randomUUID();
  try {
    await admin.unsafe(`CREATE SCHEMA ${namespace}`);
    await client.unsafe(readFileSync('scripts/db/50_data_library.sql', 'utf8'));
    await client.unsafe(readFileSync('scripts/db/51_browser_sources.sql', 'utf8'));
    const service = new DataLibraryService(drizzle(client));

    // Three sources mention the term; only the first two are granted.
    const first = await service.create(owner, { kind: 'page', title: '甲', text: '库存周转天数下降。' });
    const second = await service.create(owner, { kind: 'page', title: '乙', text: '库存周转天数改善。' });
    await service.create(owner, { kind: 'page', title: '丙', text: '库存周转天数上升。' });
    const granted = [first.latestVersionId!, second.latestVersionId!];

    // A limit of 1 over a 2-item grant reports truncation for the grant, and
    // never returns the ungranted third document to fill the page.
    const one = await service.search(owner, { query: '库存周转天数', limit: 1 }, { scope: { versionIds: granted } });
    assert.equal(one.items.length, 1);
    assert.equal(one.truncated, true, 'truncated counts the authorized matches');
    assert.ok(granted.includes(one.items[0].versionId));

    const all = await service.search(owner, { query: '库存周转天数', limit: 10 }, { scope: { versionIds: granted } });
    assert.equal(all.items.length, 2);
    assert.equal(all.truncated, false);
  } finally {
    await client.end();
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
    await admin.end();
  }
});

test('exact-version scope matches immutable version columns only, and asOf pushes down point-in-time cutoffs', { skip: !databaseUrl }, async () => {
  const namespace = `library_immutable_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
  const client = postgres(databaseUrl!, { max: 3, onnotice: () => {}, connection: { search_path: namespace } });
  const db = drizzle(client);
  const owner = randomUUID();
  try {
    await admin.unsafe(`CREATE SCHEMA ${namespace}`);
    await client.unsafe(readFileSync('scripts/db/50_data_library.sql', 'utf8'));
    await client.unsafe(readFileSync('scripts/db/51_browser_sources.sql', 'utf8'));
    const service = new DataLibraryService(db);

    const created = await service.create(owner, {
      kind: 'page',
      title: '初始报告标题',
      description: '初始摘要',
      text: 'V1_BODY_METRIC 净利率改善',
    });
    const v1Id = created.latestVersionId!;
    await db.update(dataLibraryVersions)
      .set({ pageTitle: 'V1_IMMUTABLE_PAGE_TITLE', observedAt: new Date('2026-01-10T10:00:00.000Z') })
      .where(eq(dataLibraryVersions.id, v1Id));

    // Re-sync mutates source title/description and produces v2 at a later timestamp.
    await service.update(owner, created.id, {
      title: 'MUTATED_FUTURE_TITLE',
      description: 'MUTATED_FUTURE_DESC',
      text: 'V2_BODY_METRIC 资产减值',
    });
    const v2Id = (await service.detail(owner, created.id)).source.latestVersionId!;
    await db.update(dataLibraryVersions)
      .set({ observedAt: new Date('2026-02-10T10:00:00.000Z') })
      .where(eq(dataLibraryVersions.id, v2Id));

    // Exact-version scope on v1 must match immutable pageTitle and extractedText,
    // and must NOT match the mutated source title or description.
    const byPageTitle = await service.search(owner, { query: 'V1_IMMUTABLE_PAGE_TITLE' }, { scope: { versionIds: [v1Id] } });
    assert.equal(byPageTitle.items.length, 1);
    assert.equal(byPageTitle.items[0].versionId, v1Id);

    const byMutatedTitle = await service.search(owner, { query: 'MUTATED_FUTURE_TITLE' }, { scope: { versionIds: [v1Id] } });
    assert.equal(byMutatedTitle.items.length, 0, 'mutable source title must not match historical exact version scope');
    const byMutatedDesc = await service.search(owner, { query: 'MUTATED_FUTURE_DESC' }, { scope: { versionIds: [v1Id] } });
    assert.equal(byMutatedDesc.items.length, 0, 'mutable source description must not match historical exact version scope');

    // Personal unscoped search respects `asOf` and excludes versions observed after `asOf`.
    const beforeV2 = await service.search(owner, { query: 'V2_BODY_METRIC', asOf: '2026-01-20T00:00:00.000Z' });
    assert.equal(beforeV2.items.length, 0);
    const afterV2 = await service.search(owner, { query: 'V2_BODY_METRIC', asOf: '2026-02-20T00:00:00.000Z' });
    assert.equal(afterV2.items.length, 1);
    assert.equal(afterV2.items[0].versionId, v2Id);

    // Combining `asOf` and `scope.observedThrough` enforces the earlier cutoff.
    const earlierAsOf = await service.search(
      owner,
      { query: 'V1_BODY_METRIC', asOf: '2026-01-05T00:00:00.000Z' },
      { scope: { versionIds: [v1Id], observedThrough: new Date('2026-03-01T00:00:00.000Z') } },
    );
    assert.equal(earlierAsOf.items.length, 0);
  } finally {
    await client.end();
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
    await admin.end();
  }
});

test('ResearchToolsService search_data_library preserves v1 grants for teams and roster friends after v2 re-sync and enforces personal asOf', { skip: !databaseUrl }, async () => {
  const namespace = `library_e2e_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} });
  const client = postgres(databaseUrl!, { max: 5, onnotice: () => {}, connection: { search_path: namespace } });
  const db = drizzle(client);
  const owner = randomUUID();
  const prevWorkspace = process.env.TEAM_WORKSPACE_ENABLED;
  const prevResearch = process.env.TEAM_RESEARCH_ENABLED;
  process.env.TEAM_WORKSPACE_ENABLED = 'true';
  process.env.TEAM_RESEARCH_ENABLED = 'true';
  try {
    await admin.unsafe(`CREATE SCHEMA ${namespace}`);
    await client.unsafe(readFileSync('scripts/db/01_schema.sql', 'utf8'));
    await client`INSERT INTO users(id, username, password_hash) VALUES (${owner}, ${'lib-' + owner.slice(0, 16)}, 'fixture')`;
    const [connection] = await db.insert(modelConnections).values({
      owner, name: 'Fixture model', baseUrl: 'https://fixture.invalid', fastModel: 'fixture', slowModel: 'fixture', apiKeyEnc: 'unused',
    }).returning();
    await db.insert(llmBudgetSettings).values({ owner, inputUsdPerMillion: '1', outputUsdPerMillion: '2' });

    const library = new DataLibraryService(db);
    const tools = new ResearchToolsService(
      db,
      {} as never,
      {} as never,
      { getPreferences: async () => ({ autoArchive: false, recallEnabled: false }) } as never,
      library,
    );

    // 1. Create source v1 and grant it to both a Team and a Roster Friend, then re-sync source to v2.
    const source = await library.create(owner, {
      kind: 'page',
      title: 'Q1 纪要',
      text: 'GRANTED_V1_ALPHA 研发投入稳步增长',
    });
    const v1Id = source.latestVersionId!;
    await db.update(dataLibraryVersions)
      .set({ observedAt: new Date('2026-03-01T10:00:00.000Z') })
      .where(eq(dataLibraryVersions.id, v1Id));
    const v1Ref = { kind: 'document_version' as const, id: v1Id, revision: '1', availability: 'available' as const };

    // Set up Team with v1 grant.
    const runtime = new TeamRuntimeAdapter({
      prepareTeamSessionInTransaction: async (tx, context) => {
        const checkpoint = newCheckpoint(teamCouncilMembers(context), { independent: true });
        checkpoint.teamContext = context;
        const cfg = normalizeBuilderConfig({
          name: 'Fixture', template: 'guard', tickers: ['PORTFOLIO'], minimumRating: 'Buy', customPrompt: '',
          maxOrderPct: 5, dailyLossLimitPct: 3, maxOrdersPerDay: 1, notifyOnProposal: false, priceRules: [],
          language: 'zh-CN', council: { enabled: true, members: teamCouncilMembers(context), webResearch: false },
        });
        const [session] = await tx.insert(councilSessions).values({
          owner: context.ownerId, profileVersion: 1, profileSnapshot: cfg, ticker: 'PORTFOLIO',
          scene: 'portfolio_daily', teamCommissionId: context.commissionId, teamContext: context, checkpoint, taskId: context.commissionId,
        }).returning();
        return { sessionId: session.id, cycleId: checkpoint.cycleId, rootBudgetTaskId: context.commissionId };
      },
      runTeamSessionOnce: async () => {},
      cancelTeamSession: async () => {},
      recoverTeamSession: async () => {},
    } as Pick<CouncilService, 'prepareTeamSessionInTransaction' | 'runTeamSessionOnce' | 'cancelTeamSession' | 'recoverTeamSession'> as CouncilService);
    const store = new TeamStore(db);
    const teamsService = new TeamsService(store);
    const teamVersions = new TeamVersionService(store, runtime);
    const teamCommissionsService = new TeamCommissionService(store, runtime);
    const teamSources = new TeamSourceAccessService(store);

    const createdTeam = await teamsService.create(owner, { requestKey: randomUUID(), name: 'Versioned grant team' });
    const teamDetail0 = await teamsService.detail(owner, createdTeam.id);
    const grantRes = await teamSources.grant(owner, createdTeam.id, {
      requestKey: randomUUID(), expectedScopeRevision: teamDetail0.scopeRevision, sourceRef: v1Ref,
    });
    const roleId = randomUUID();
    const semantic: TeamSemanticConfig = {
      schemaVersion: 1,
      departments: [],
      relations: [],
      defaults: { leadRoleId: roleId, parallelism: 1 },
      roles: [{
        id: roleId, departmentId: null, participation: 'enabled', responsibility: 'Analyze v1',
        expectedOutput: 'Evidence', executor: { executionMode: 'model', connectionId: connection.id, model: 'fixture', settings: {} },
        allowedToolIds: ['search_data_library'], sourceGrantIds: [grantRes.grant.id],
      }],
    };
    const teamDetail1 = await teamsService.detail(owner, createdTeam.id);
    const savedDraft = await teamsService.save(owner, createdTeam.id, 'draft', {
      requestKey: randomUUID(), expectedSemanticRevision: teamDetail1.semanticRevision, config: semantic,
    });
    const pubPreview = await teamVersions.publishPreview(owner, createdTeam.id, {
      requestKey: randomUUID(), expectedSemanticRevision: savedDraft.semanticRevision,
    });
    const published = await teamVersions.publish(owner, createdTeam.id, {
      requestKey: randomUUID(), previewId: pubPreview.previewId, previewHash: pubPreview.previewHash,
    });
    const [account] = await db.insert(paperAccounts).values({
      owner, name: 'Team paper', initialCash: '10000', cashBalance: '10000', isActive: true,
    }).returning();
    const bindPreview = await teamVersions.bindingPreview(owner, createdTeam.id, {
      requestKey: randomUUID(), action: 'assign', accountId: account.id, teamVersionId: published.version.id,
      expectedBindingRevision: 0, expectedAccountBindingId: null, executionChoice: 'keep_confirmed_rules', acknowledgePendingReapproval: true,
    });
    await teamVersions.binding(owner, createdTeam.id, {
      requestKey: randomUUID(), previewId: bindPreview.previewId, previewHash: bindPreview.previewHash,
    });
    const workItems: TeamWorkItem[] = [{
      workKey: 'W1', roleId, taskKind: 'summary', objective: 'Check v1', expectedOutput: 'Evidence',
      inputRefs: [v1Ref], dependencyWorkKeys: [], reviewerRoleId: roleId, reviewMode: 'self_check', requestedByRoleIds: [],
    }];
    const teamDetail2 = await teamsService.detail(owner, createdTeam.id);
    const commPreview = await teamCommissionsService.preview(owner, createdTeam.id, {
      requestKey: randomUUID(), teamVersionId: published.version.id, bindingId: teamDetail2.binding!.id,
      expectedBindingRevision: teamDetail2.bindingRevision, leadRoleId: roleId, participantRoleIds: [roleId],
      supervisorRoleIds: [], objective: 'Verify v1 grant survives v2 resync', expectedOutput: 'Evidence',
      dataCutoffAt: '2026-03-15T00:00:00.000Z', deadlineAt: new Date(Date.now() + 3_600_000).toISOString(),
      parallelism: 1, inputRefs: [], conflictResolutions: [], work: workItems,
      budget: { budgetMode: 'cost_and_calls', ceiling: { amount: '1', currency: 'USD' }, callLimit: 4, paidRevisionLimit: 0 },
    });
    const commCreated = await teamCommissionsService.create(owner, createdTeam.id, {
      requestKey: randomUUID(), previewId: commPreview.previewId, previewHash: commPreview.previewHash,
    });
    const worker = new TeamCommissionWorker(store, runtime, teamCommissionsService);
    await worker.runOnce();
    await worker.runOnce();
    const [commRow] = await db.select().from(teamCommissions).where(eq(teamCommissions.id, commCreated.commissionId));
    const [rawTeamSession] = await db.select().from(councilSessions).where(eq(councilSessions.id, commRow.sessionId!));
    const [teamSession] = await db.update(councilSessions).set({
      status: 'running',
      checkpoint: { ...rawTeamSession.checkpoint!, workflow: { goal: 'comprehensive', peers: [], parallelism: 1, recallEnabled: false } },
    }).where(eq(councilSessions.id, rawTeamSession.id)).returning();
    const teamCtx = commissionContext(commRow);
    const compiledWork = commRow.plan.work[0];
    const teamMemberId = teamCtx.members[0].memberId;
    await db.insert(councilResearchTasks).values({
      owner, sessionId: teamSession.id, cycleId: teamSession.checkpoint!.cycleId, revision: teamSession.revision,
      key: compiledWork.taskKind, position: 0, memberId: teamMemberId, reviewerMemberId: teamMemberId,
      dependencies: [], dependencyWorkKeys: compiledWork.dependencyWorkKeys, workKey: compiledWork.workKey,
      assignment: compiledWork, state: 'queued', skills: [], attempts: [],
    });
    const wfStore = new CouncilWorkflowStore(db);
    const [w1Task] = await wfStore.list(owner, teamSession.id, teamSession.checkpoint!.cycleId);
    await wfStore.claim(teamSession, w1Task, 'work');
    const teamScope: ResearchToolScope = {
      teamId: createdTeam.id, sessionId: teamSession.id, revision: teamSession.revision,
      memberId: teamMemberId, memberName: 'Analyst', turn: 0, ticker: teamSession.ticker,
      language: teamSession.language, webResearch: false, expiresAt: Date.now() + 60_000, memoryReferences: [],
    };

    // Set up Roster Friend with v1 ref.
    const roster = new AgentRosterService(db);
    const friend = await roster.create(owner, {
      requestKey: 'friend-v1',
      executor: { executionMode: 'model', connectionId: connection.id, model: 'fast' },
      allowedToolIds: ['get_discussion_context', 'search_data_library'],
      allowedSources: [v1Ref],
    });
    const friendMembers = await roster.resolveMembers(owner, [{ agentId: friend.id, agentVersionId: friend.currentVersionId }]);
    const friendCfg = normalizeBuilderConfig({
      name: 'Friend cfg', template: 'guard', tickers: ['AAPL'], minimumRating: 'Buy', customPrompt: '',
      maxOrderPct: 5, dailyLossLimitPct: 3, maxOrdersPerDay: 1, notifyOnProposal: false,
    });
    friendCfg.council = { enabled: true, members: friendMembers, webResearch: false };
    const [friendSession] = await db.insert(councilSessions).values({
      owner, profileVersion: 1, profileSnapshot: friendCfg, ticker: 'AAPL', language: 'en', status: 'running',
      checkpoint: newCheckpoint(friendMembers, { independent: true }),
      evidenceSnapshot: [{
        id: 'ev-v1', title: source.title, content: 'GRANTED_V1_ALPHA', role: 'fundamental', evidenceType: 'other',
        sourceName: 'Library', sourceUrl: null, fetchedAt: '2026-03-01T10:00:00.000Z', relevanceScore: 1,
        libraryReferences: [{ sourceId: source.id, versionId: v1Id }],
      }],
    }).returning();
    const friendScope: ResearchToolScope = {
      sessionId: friendSession.id, revision: friendSession.revision, memberId: friendMembers[0].id,
      memberName: friendMembers[0].name, turn: 0, ticker: 'AAPL', language: 'en', webResearch: false, expiresAt: Date.now() + 60_000,
    };

    // Now re-sync the source to v2 with completely new text and mutated title!
    await library.update(owner, source.id, {
      title: 'UNGRANTED_V2_TITLE_SECRET',
      text: 'UNGRANTED_V2_OMEGA 机密新版本内容',
    });
    const v2Id = (await library.detail(owner, source.id)).source.latestVersionId!;
    assert.notEqual(v2Id, v1Id);
    await db.update(dataLibraryVersions)
      .set({ observedAt: new Date('2026-03-10T10:00:00.000Z') })
      .where(eq(dataLibraryVersions.id, v2Id));

    // Team search_data_library MUST still find v1 and MUST NOT leak v2 or mutated title.
    const teamHit = await tools.call(owner, teamScope, {
      callId: 'team-hit-v1', name: 'search_data_library', arguments: { query: 'GRANTED_V1_ALPHA' },
    });
    assert.equal(teamHit.status, 'succeeded', 'team v1 grant must stay searchable after v2 re-sync');
    assert.match(JSON.stringify(teamHit.data), new RegExp(v1Id));
    assert.doesNotMatch(JSON.stringify(teamHit.data), /UNGRANTED_V2_OMEGA/);

    const teamLeakBody = await tools.call(owner, teamScope, {
      callId: 'team-no-v2', name: 'search_data_library', arguments: { query: 'UNGRANTED_V2_OMEGA' },
    });
    assert.equal(teamLeakBody.status, 'unavailable');
    assert.doesNotMatch(JSON.stringify(teamLeakBody), /UNGRANTED_V2_OMEGA/);

    const teamLeakTitle = await tools.call(owner, teamScope, {
      callId: 'team-no-mutated-title', name: 'search_data_library', arguments: { query: 'UNGRANTED_V2_TITLE_SECRET' },
    });
    assert.equal(teamLeakTitle.status, 'unavailable', 'mutated source title must not match team v1 scope');

    // Roster friend search_data_library MUST still find v1 via SQL pushdown and MUST NOT leak v2.
    const friendHit = await tools.call(owner, friendScope, {
      callId: 'friend-hit-v1', name: 'search_data_library', arguments: { query: 'GRANTED_V1_ALPHA' },
    });
    assert.equal(friendHit.status, 'succeeded', 'roster friend v1 selection must stay searchable after v2 re-sync');
    assert.match(JSON.stringify(friendHit.data), new RegExp(v1Id));
    assert.doesNotMatch(JSON.stringify(friendHit.data), /UNGRANTED_V2_OMEGA/);

    const friendLeakBody = await tools.call(owner, friendScope, {
      callId: 'friend-no-v2', name: 'search_data_library', arguments: { query: 'UNGRANTED_V2_OMEGA' },
    });
    assert.equal(friendLeakBody.status, 'unavailable');
    assert.doesNotMatch(JSON.stringify(friendLeakBody), /UNGRANTED_V2_OMEGA/);

    const friendLeakTitle = await tools.call(owner, friendScope, {
      callId: 'friend-no-mutated-title', name: 'search_data_library', arguments: { query: 'UNGRANTED_V2_TITLE_SECRET' },
    });
    assert.equal(friendLeakTitle.status, 'unavailable');

    // Personal mode search_data_library with `asOf` excludes versions observed after `asOf`.
    const personalCfg = normalizeBuilderConfig({
      name: 'Personal cfg', template: 'balanced', tickers: ['AAPL'], minimumRating: 'Buy', customPrompt: '',
      maxOrderPct: 5, dailyLossLimitPct: 3, maxOrdersPerDay: 1, notifyOnProposal: false,
      council: {
        enabled: true,
        webResearch: false,
        members: [{ id: 'researcher', name: 'Researcher', role: 'researcher', instructions: '', model: 'fast' }],
      },
    });
    const [personalSession] = await db.insert(councilSessions).values({
      owner, profileVersion: 1, profileSnapshot: personalCfg, ticker: 'AAPL', language: 'en', status: 'running', revision: 1,
      checkpoint: { cycleId: randomUUID(), nextTurn: 0, turns: [{ memberId: 'researcher', phase: 'opening' }], toolKindsUsed: [], pendingResearch: [] },
    }).returning();
    const personalScope: ResearchToolScope = {
      sessionId: personalSession.id, revision: 1, memberId: 'researcher', memberName: 'Researcher',
      turn: 0, ticker: 'AAPL', language: 'en', webResearch: false, expiresAt: Date.now() + 60_000,
    };

    const personalBefore = await tools.call(owner, personalScope, {
      callId: 'personal-before-v2',
      name: 'search_data_library',
      arguments: { query: 'UNGRANTED_V2_OMEGA', asOf: '2026-03-05T00:00:00.000Z' },
    });
    assert.equal(personalBefore.status, 'unavailable', 'personal asOf before v2 observation must exclude v2');

    const personalAfter = await tools.call(owner, personalScope, {
      callId: 'personal-after-v2',
      name: 'search_data_library',
      arguments: { query: 'UNGRANTED_V2_OMEGA', asOf: '2026-03-20T00:00:00.000Z' },
    });
    assert.equal(personalAfter.status, 'succeeded', 'personal asOf after v2 observation must include v2');
    assert.match(JSON.stringify(personalAfter.data), new RegExp(v2Id));
  } finally {
    process.env.TEAM_WORKSPACE_ENABLED = prevWorkspace;
    process.env.TEAM_RESEARCH_ENABLED = prevResearch;
    await client.end();
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
    await admin.end();
  }
});
