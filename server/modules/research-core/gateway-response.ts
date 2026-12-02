import { z } from 'zod';

const code = z.union([z.string(), z.number(), z.null()]);
const error = z.union([z.string(), z.object({
  message: z.string().optional(), type: z.string().nullable().optional(), code: code.optional(),
  param: z.string().nullable().optional(), status: z.number().optional(),
}).strict()]);
const admissionError = z.object({ error: error.optional(), message: z.string().optional(),
  code: code.optional(), type: z.string().optional(), status: z.number().optional(), request_id: z.string().optional(),
}).strict();

/** Only a complete, recognized admission error may release a reservation.
 * Strings (including SSE/HTML/truncated JSON), usage, output and unknown fields
 * are ambiguous regardless of HTTP status. Empty JSON admission replies remain supported. */
export function isUnbilledGatewayRejection(status: number, body: unknown): boolean {
  if (![400, 401, 403, 404, 405, 413, 422, 429, 502, 503, 504].includes(status)) return false;
  const parsed = admissionError.safeParse(body);
  return parsed.success && (parsed.data.status === undefined || parsed.data.status === status);
}
