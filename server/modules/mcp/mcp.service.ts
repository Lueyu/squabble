/**
 * @file server/modules/mcp/mcp.service.ts
 * @description MCP (Model Context Protocol) server implementation.
 *
 * Speaks the MCP Streamable HTTP transport: a single POST endpoint
 * accepting JSON-RPC 2.0 messages. Implements the minimum surface an MCP
 * client needs: initialize → tools/list → tools/call. Each call is
 * authenticated against an agent session (Bearer token) and scoped by that
 * session's permission, daily spending limit and approval mode.
 *
 * Tools exposed:
 *  - get_portfolio      : paper account overview (positions, equity, cash)
 *  - get_quotes         : live quotes for a list of tickers
 *  - get_research_report: the latest multi-agent deep report for a ticker
 *  - place_paper_order  : buy/sell on the paper account (guarded)
 *  - list_orders        : recent paper orders for this session's owner
 *  - import_holdings    : create holdings from extracted rows
 */
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { DRIZZLE_DATABASE, type PostgresJsDatabase } from '../../common/platform';
import {
  agentSessions,
  deepReport,
  paperOrders,
} from '../../database/schema';
import { PaperTradingService } from '../paper-trading/paper-trading.service';
import { requireActivePaperAccount } from '../paper-trading/simulation-account';
import { QuoteService } from '../quote/quote.service';
import { ImportService } from '../import/import.service';
import type {
  AgentSession,
  CreateAgentSessionDto,
  AgentPermission,
  AgentApprovalMode,
} from '@shared/api.interface';
import {
  WRITE_TOOLS,
  isMcpToolName,
  toolArgumentSchemas,
  type McpToolName,
} from './mcp.requests';
import { z } from 'zod';

/** A validated agent session context attached to an MCP request. */
export interface McpSessionContext {
  sessionId: string;
  userId: string;
  name: string;
  dailyLimitUsd: number;
  permission: AgentPermission;
  approvalMode: AgentApprovalMode;
}

/** JSON-RPC tool descriptor. */
interface ToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Generate a random session token. */
function generateToken(): string {
  return `sq-${randomBytes(24).toString('hex')}`;
}

/**
 * Tool descriptions shown to the MCP client. Kept bilingual because the agent
 * prompts in this project are Chinese while the protocol surface is English.
 */
const TOOL_DESCRIPTIONS: Record<McpToolName, string> = {
  get_portfolio:
    '获取模拟盘账户概览：现金、净值、持仓（含现价和浮盈亏）、今日盈亏、AI 盯盘状态。Get the paper trading account overview: cash, equity, positions with live prices and unrealized P&L, today\'s P&L, and bot status.',
  get_quotes:
    '获取股票实时行情。支持美股（如 AAPL）、港股（如 0700）、A股（如 600519）。Get live stock quotes. Supports US (AAPL), HK (0700), and CN (600519) markets.',
  get_research_report:
    '获取指定股票的最新 AI 深度研究报告（多空辩论、批评者审视、风控检查、评级）。Get the latest AI deep research report for a stock (bull/bear debate, critic review, risk gates, rating).',
  place_paper_order:
    '在模拟盘下单（买入或卖出）。订单会经过风控检查（日亏损熔断、单笔上限、频次上限）。如果代理会话设置了"需要审批"模式，订单将进入待审批状态。重试时请带上同一个 idempotencyKey，避免重复下单。Place a paper trading order (buy or sell). Orders go through risk gates; in approval mode the order stays pending. Reuse the same idempotencyKey when retrying so a lost response cannot double-fill.',
  list_orders:
    '获取最近的模拟盘订单（含状态：已成交/待审批/被风控拦截）。Get recent paper trading orders (including status: filled/pending_approval/rejected).',
  import_holdings:
    '将持仓数据导入吵股（创建真实的持仓记录）。输入为股票代码、股数、成本价的列表。需要 trade 权限。Import holdings into Squabble (creates real holding records). Requires trade permission.',
};

/** Render Zod issues as one actionable sentence for the agent. */
function formatIssues(tool: string, error: z.ZodError): string {
  const details = error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
  return `Invalid arguments for ${tool} / ${tool} 参数不合法: ${details}`;
}

@Injectable()
export class McpService {
  private readonly logger = new Logger('Mcp');

  constructor(
    @Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase,
    private readonly paperTrading: PaperTradingService,
    private readonly quoteService: QuoteService,
    private readonly importService: ImportService,
  ) {}

  // ------------------------------------------------------------------
  // Agent session CRUD (user-facing API, not MCP)
  // ------------------------------------------------------------------

  /** List the caller's agent sessions (tokens are never returned). */
  async listSessions(userId: string): Promise<AgentSession[]> {
    const rows = await this.db
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.owner, userId))
      .orderBy(desc(agentSessions.createdAt));
    return rows.map((r) => this.mapSession(r));
  }

  /** Create a new agent session and return it with the token (shown once). */
  async createSession(userId: string, dto: CreateAgentSessionDto): Promise<AgentSession> {
    const name = (dto.name ?? '').trim();
    if (!name) throw new BadRequestException('Please provide an agent name');
    const token = generateToken();
    const [row] = await this.db
      .insert(agentSessions)
      .values({
        owner: userId,
        name,
        token,
        dailyLimitUsd: String(dto.dailyLimitUsd ?? 500),
        permission: dto.permission ?? 'trade',
        approvalMode: dto.approvalMode ?? 'require_approval',
      })
      .returning();
    return this.mapSession(row, token);
  }

  /** Update a session's limits/mode (owner-scoped). */
  async updateSession(
    userId: string,
    id: string,
    patch: { dailyLimitUsd?: number; permission?: AgentPermission; approvalMode?: AgentApprovalMode },
  ): Promise<AgentSession> {
    const values: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.dailyLimitUsd != null && patch.dailyLimitUsd > 0) {
      values.dailyLimitUsd = String(patch.dailyLimitUsd);
    }
    if (patch.permission) values.permission = patch.permission;
    if (patch.approvalMode) values.approvalMode = patch.approvalMode;
    const [row] = await this.db
      .update(agentSessions)
      .set(values)
      .where(and(eq(agentSessions.owner, userId), eq(agentSessions.id, id)))
      .returning();
    if (!row) throw new NotFoundException('Session not found');
    return this.mapSession(row);
  }

  /** Revoke a session (owner-scoped). */
  async revokeSession(userId: string, id: string): Promise<void> {
    await this.db
      .update(agentSessions)
      .set({ status: 'revoked', updatedAt: new Date() })
      .where(and(eq(agentSessions.owner, userId), eq(agentSessions.id, id)));
  }

  // ------------------------------------------------------------------
  // MCP protocol: authentication + tool dispatch
  // ------------------------------------------------------------------

  /** Validate the Bearer token against an active agent session. */
  async authenticate(token: string): Promise<McpSessionContext> {
    if (!token) throw new UnauthorizedException('Missing MCP token');
    const [row] = await this.db
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.token, token));
    if (!row) throw new UnauthorizedException('Invalid MCP token');
    if (row.status !== 'active') throw new ForbiddenException('This agent session has been revoked');
    // Track usage.
    await this.db
      .update(agentSessions)
      .set({ lastUsedAt: new Date() })
      .where(eq(agentSessions.id, row.id));
    return {
      sessionId: row.id,
      userId: row.owner,
      name: row.name,
      dailyLimitUsd: Number(row.dailyLimitUsd),
      permission: row.permission as AgentPermission,
      approvalMode: row.approvalMode as AgentApprovalMode,
    };
  }

  /**
   * List the tools this session may call. A read-only session never sees the
   * write tools, so an agent cannot be tricked into calling one it may not use.
   */
  getTools(ctx?: McpSessionContext): ToolDescriptor[] {
    const names = Object.keys(toolArgumentSchemas) as McpToolName[];
    return names
      .filter((name) => ctx?.permission === 'trade' || !WRITE_TOOLS.has(name))
      .map((name) => ({
        name,
        description: TOOL_DESCRIPTIONS[name],
        // Derived from the validating schema, so a tool can never advertise a
        // parameter it does not check (or omit one it requires).
        inputSchema: z.toJSONSchema(toolArgumentSchemas[name], { io: 'input' }) as Record<string, unknown>,
      }));
  }

  /** Dispatch a tools/call request. */
  async callTool(ctx: McpSessionContext, name: string, args: Record<string, unknown>): Promise<unknown> {
    this.logger.log(`tool=${name} session=${ctx.name}`);
    if (!isMcpToolName(name)) throw new BadRequestException(`未知工具: ${name}`);
    // The authorization gate runs before any argument is read, so a read-only
    // session cannot reach a write path even with a well-formed payload.
    if (WRITE_TOOLS.has(name) && ctx.permission !== 'trade') {
      throw new ForbiddenException(`This agent session is read-only and cannot call ${name}`);
    }
    const parsed = toolArgumentSchemas[name].safeParse(args);
    if (!parsed.success) throw new BadRequestException(formatIssues(name, parsed.error));
    return this.dispatch(ctx, name, parsed.data as Record<string, unknown>);
  }

  private async dispatch(ctx: McpSessionContext, name: McpToolName, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case 'get_portfolio':
        return this.toolGetPortfolio(ctx);
      case 'get_quotes':
        return this.toolGetQuotes(ctx, args);
      case 'get_research_report':
        return this.toolGetResearchReport(ctx, args);
      case 'place_paper_order':
        return this.toolPlaceOrder(ctx, args);
      case 'list_orders':
        return this.toolListOrders(ctx, args);
      case 'import_holdings':
        return this.toolImportHoldings(ctx, args);
    }
  }

  // ------------------------------------------------------------------
  // Tool implementations
  // ------------------------------------------------------------------

  private async toolGetPortfolio(ctx: McpSessionContext) {
    const overview = await this.paperTrading.getOverview(ctx.userId);
    return {
      accountId: overview.account.id,
      cash: overview.account.cashBalance,
      equity: overview.equity,
      positionsValue: overview.positionsValue,
      todayPl: overview.todayPl,
      totalPl: overview.totalPl,
      totalPlPct: overview.totalPlPct,
      botEnabled: overview.account.botEnabled,
      circuitBreakerActive: overview.circuitBreakerActive,
      positions: overview.positions.map((p) => ({
        ticker: p.ticker,
        company: p.company,
        shares: Number(p.shares),
        avgCost: Number(p.avgCost),
        lastPrice: p.lastPrice ? Number(p.lastPrice) : null,
        unrealizedPl: p.unrealizedPl ? Number(p.unrealizedPl) : null,
        unrealizedPct: p.unrealizedPct ? Number(p.unrealizedPct) : null,
      })),
    };
  }

  private async toolGetQuotes(_ctx: McpSessionContext, args: Record<string, unknown>) {
    const tickers = Array.isArray(args.tickers) ? args.tickers.map(String) : [];
    if (tickers.length === 0) throw new BadRequestException('tickers cannot be empty');
    const quotes = await this.quoteService.getBatchQuotes(tickers.slice(0, 20));
    return quotes.map((q) => ({
      ticker: q.symbol,
      name: q.companyName ?? undefined,
      price: Number(q.price),
      change: Number(q.change),
      changePercent: Number(q.changePercent),
      currency: q.currency,
      market: q.market,
    }));
  }

  private async toolGetResearchReport(ctx: McpSessionContext, args: Record<string, unknown>) {
    const ticker = String(args.ticker ?? '').trim().toUpperCase();
    if (!ticker) throw new BadRequestException('ticker cannot be empty');
    const [report] = await this.db
      .select()
      .from(deepReport)
      .where(and(eq(deepReport.owner, ctx.userId), eq(deepReport.ticker, ticker)))
      .orderBy(desc(deepReport.createdAt))
      .limit(1);
    if (!report) {
      return { found: false, message: `没有 ${ticker} 的研究报告。请先在吵股中对该股票运行多智能体分析。` };
    }
    return {
      found: true,
      ticker: report.ticker,
      rating: report.rating,
      confidence: report.confidence,
      targetBear: report.targetBear ? Number(report.targetBear) : null,
      targetBase: report.targetBase ? Number(report.targetBase) : null,
      targetBull: report.targetBull ? Number(report.targetBull) : null,
      coreThesis: report.coreThesis,
      viewChange: report.viewChange,
      bullPoints: report.bullPoints,
      bearPoints: report.bearPoints,
      criticPoints: report.criticPoints,
      pmAction: report.pmAction,
      riskItems: report.riskItems,
    };
  }

  private async toolPlaceOrder(ctx: McpSessionContext, args: Record<string, unknown>) {
    // Arguments are already validated by `callTool`; permission is re-checked
    // here because this method is also reachable from internal callers.
    if (ctx.permission !== 'trade') {
      throw new ForbiddenException('This agent session is read-only and cannot place orders');
    }
    const ticker = String(args.ticker ?? '').trim();
    const side = String(args.side ?? '').trim();
    const quantity = Number(args.quantity);
    const expectedAccountId = typeof args.accountId === 'string' ? args.accountId : '';
    if (!expectedAccountId) throw new BadRequestException('accountId is required; call get_portfolio before placing a paper order');
    const account = await requireActivePaperAccount(this.db, ctx.userId);
    if (account.id !== expectedAccountId) throw new BadRequestException('Paper account changed; call get_portfolio and reassess the candidate');
    if (!ticker) throw new BadRequestException('ticker cannot be empty');
    if (side !== 'buy' && side !== 'sell') throw new BadRequestException('side must be buy or sell');
    if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new BadRequestException('quantity must be a positive integer');

    // The paper transaction enforces current session authorization and its exact USD budget.
    const order = await this.paperTrading.placeOrder(
      ctx.userId,
      {
        ticker,
        side: side as 'buy' | 'sell',
        quantity,
        orderType: 'market',
        reason: String(args.reason ?? `AI 代理 ${ctx.name} 下单`),
      },
      'agent',
      { sessionId: ctx.sessionId, agentName: ctx.name, approvalMode: ctx.approvalMode },
      false, true, undefined, undefined, undefined, expectedAccountId, undefined,
      typeof args.idempotencyKey === 'string' ? args.idempotencyKey : undefined,
    );

    // The placeOrder method returns the raw DB row; normalize for MCP.
    return {
      orderId: order.id,
      ticker: order.ticker,
      side: order.side,
      quantity: Number(order.quantity),
      status: order.status,
      filledPrice: order.filledPrice ? Number(order.filledPrice) : null,
      reason: order.reason,
      message:
        order.status === 'filled'
          ? `订单已成交 @ ${order.filledPrice}`
          : order.status === 'pending_approval'
            ? '订单已提交，等待用户审批'
            : `订单被风控拦截：${order.reason}`,
    };
  }

  private async toolListOrders(ctx: McpSessionContext, args: Record<string, unknown>) {
    const account = await requireActivePaperAccount(this.db, ctx.userId);
    const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
    const rows = await this.db
      .select()
      .from(paperOrders)
      .where(and(eq(paperOrders.owner, ctx.userId), eq(paperOrders.accountId, account.id)))
      .orderBy(desc(paperOrders.createdAt))
      .limit(limit);
    return rows.map((o) => ({
      id: o.id,
      ticker: o.ticker,
      side: o.side,
      quantity: Number(o.quantity),
      status: o.status,
      filledPrice: o.filledPrice ? Number(o.filledPrice) : null,
      reason: o.reason,
      agentName: o.agentName,
      createdAt: o.createdAt.toISOString(),
    }));
  }

  private async toolImportHoldings(ctx: McpSessionContext, args: Record<string, unknown>) {
    const rows = Array.isArray(args.rows) ? args.rows : [];
    if (rows.length === 0) throw new BadRequestException('rows cannot be empty');
    const source = String(args.source ?? 'mcp');
    const result = await this.importService.commit(ctx.userId, {
      source: source as 'csv',
      rows: rows.map((r: Record<string, unknown>) => ({
        ticker: String(r.ticker ?? ''),
        shares: Number(r.shares ?? 0),
        avgCost: r.avgCost != null ? Number(r.avgCost) : null,
        company: r.company != null ? String(r.company) : null,
      })),
      filename: `mcp:${ctx.name}`,
    });
    return result;
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  /** Sum today's filled buy-order notional for a session (USD). */
  private mapSession(
    row: typeof agentSessions.$inferSelect,
    token?: string,
  ): AgentSession {
    return {
      id: row.id,
      name: row.name,
      dailyLimitUsd: String(row.dailyLimitUsd),
      permission: row.permission as AgentPermission,
      approvalMode: row.approvalMode as AgentApprovalMode,
      status: row.status as 'active' | 'revoked',
      lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
      ...(token ? { token } : {}),
    };
  }
}
