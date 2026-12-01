/**
 * @file server/modules/mcp/mcp.requests.ts
 * @description Zod schemas for the inbound MCP surface.
 *
 * Two layers are validated here:
 *  - the JSON-RPC envelope, so a malformed body is rejected as `-32602`
 *    (invalid params) instead of reaching the dispatcher;
 *  - each tool's `arguments`, so business validation reports a protocol-level
 *    tool error (`isError: true`) rather than a transport failure.
 *
 * Tool schemas are the single source of truth: `getTools()` derives the
 * advertised `inputSchema` from them, so a tool can never advertise parameters
 * it does not validate.
 */
import { z } from 'zod';

/** Ticker shapes accepted by the quote and order tools (US, HK, CN). */
const ticker = z.string().trim().min(1).max(20);

/** JSON-RPC request envelope accepted by `POST /mcp`. */
export const jsonRpcRequest = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: z.union([z.string(), z.number(), z.null()]).optional(),
    method: z.string().min(1).max(100),
    params: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

/** `tools/call` params: a known method requires a name and object arguments. */
export const toolCallParams = z
  .object({
    name: z.string().trim().min(1).max(64),
    arguments: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

/** `get_portfolio` takes no arguments; unknown keys are a caller bug. */
export const getPortfolioArgs = z.object({}).strict();

/** `get_quotes` needs a bounded, non-empty ticker list. */
export const getQuotesArgs = z
  .object({
    tickers: z.array(ticker).min(1).max(50),
  })
  .strict();

/** `get_research_report` reads one ticker. */
export const getResearchReportArgs = z
  .object({
    ticker,
  })
  .strict();

/**
 * `place_paper_order` mirrors the risk gates: a positive integer quantity and a
 * direction. `idempotencyKey` lets a client retry a request whose response was
 * lost without placing a second order.
 */
export const placePaperOrderArgs = z
  .object({
    accountId: z.string().uuid(),
    ticker,
    side: z.enum(['buy', 'sell']),
    quantity: z.number().int().positive().max(1_000_000),
    reason: z.string().trim().max(200).optional(),
    idempotencyKey: z.string().trim().min(8).max(128).optional(),
  })
  .strict();

/** `list_orders` reads a bounded page. */
export const listOrdersArgs = z
  .object({
    limit: z.number().int().min(1).max(50).default(10),
  })
  .strict();

/**
 * `import_holdings` writes real holdings, so every row is validated before the
 * import service sees it. `avgCost` is optional because a cost basis may be
 * unknown, but it must be non-negative when present.
 */
export const importHoldingsArgs = z
  .object({
    rows: z
      .array(
        z
          .object({
            ticker,
            shares: z.number().positive().max(1_000_000_000),
            avgCost: z.number().min(0).max(1_000_000_000).nullish(),
            company: z.string().trim().max(120).nullish(),
          })
          .strict(),
      )
      .min(1)
      .max(500),
    source: z.string().trim().min(1).max(40).default('mcp'),
  })
  .strict();

/** Argument schema per tool name. */
export const toolArgumentSchemas = {
  get_portfolio: getPortfolioArgs,
  get_quotes: getQuotesArgs,
  get_research_report: getResearchReportArgs,
  place_paper_order: placePaperOrderArgs,
  list_orders: listOrdersArgs,
  import_holdings: importHoldingsArgs,
} as const;

/** Tool names this server exposes. */
export type McpToolName = keyof typeof toolArgumentSchemas;

/** True when `name` is a tool this server knows. */
export function isMcpToolName(name: string): name is McpToolName {
  return Object.hasOwn(toolArgumentSchemas, name);
}

/** Tools that mutate state, and therefore require `trade` permission. */
export const WRITE_TOOLS: ReadonlySet<McpToolName> = new Set<McpToolName>([
  'place_paper_order',
  'import_holdings',
]);
