import { z } from 'zod';
import { thesisCandidateSchema } from '../research-memory/research-memory.requests';

const text = (max: number) => z.string().trim().min(1).max(max);
const lines = (max = 12, length = 2000) => z.array(text(length)).max(max);
/** Structural contract shared by decoding and delivery acceptance. Semantic source checks remain local. */
export const researchWorkDeliverySchema = z.object({
  conclusion: text(6000), evidenceIds: lines(20), asOf: text(40),
  currency: z.string().regex(/^[A-Z]{3}$/u).nullable(), units: text(100),
  assumptions: lines(), gaps: lines(),
  skillVersions: z.array(z.object({ id: text(200), version: text(100), hash: text(200) })),
  response: z.object({ thesis: text(6000), evidencePoints: lines(), risks: lines(), nextChecks: lines(), details: text(20000).optional() }).strict(),
}).strict();

/** Summary-only memory proposals extend the same core work contract. */
export const researchDeliverySchema = researchWorkDeliverySchema.extend({
  thesisCandidates: z.array(thesisCandidateSchema).min(1).max(5).optional(),
  researchStance: z.enum(['positive', 'balanced', 'cautious']).optional(),
}).strict();

export const researchReviewSchema = z.object({ accepted: z.boolean(), feedback: text(2000) }).strict();
export const researchValuationDeliverySchema = researchWorkDeliverySchema.extend({
  valuationScenario: z.object({ metric: z.enum(['earnings', 'revenue', 'book_value']),
    multiples: z.object({ bear: z.number().finite().nonnegative(), base: z.number().finite().nonnegative(),
      bull: z.number().finite().nonnegative() }).strict() }).strict(),
});
export const researchBatchReviewSchema = z.object({ reviews: z.array(researchReviewSchema.extend({
  taskId: text(200), submittedAttemptId: text(200),
})).min(1).max(10) }).strict();
export const reportRevisionSchema = z.object({ content: text(30000) }).strict();
