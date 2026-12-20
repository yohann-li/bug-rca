import { z } from 'zod';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !!value.trim());
const reference = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('source'),
    file: text(256),
    repoKey: text(64),
    baseSha: z.string().regex(/^[a-f0-9]{40}$/),
    sha256: digest,
  }),
  z.object({ kind: z.literal('artifact'), file: text(256), sha256: digest }),
  z.object({
    kind: z.literal('receipt'),
    artifactRef: z
      .string()
      .regex(/^check-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
    recordSha256: digest,
  }),
]);

// Public projection of the accepted entry review. Detailed prediction samples
// and follow-up instructions remain in the private evidence archive.
const item = z
  .object({
    id: text(64),
    classification: z.enum([
      'defect',
      'expected',
      'change',
      'new_request',
      'improvement',
      'pending',
    ]),
    observation: text(600),
    basis: text(600),
    references: z.array(reference).max(8),
    causality: z.discriminatedUnion('status', [
      z.object({ status: z.literal('pending') }),
      z.object({ status: z.literal('not_applicable') }),
      z.object({
        status: z.literal('compared'),
        cause: text(160),
        alternative: text(160),
        referenceIndex: z.number().int().nonnegative(),
      }),
    ]),
  })
  .refine(
    ({ references, classification, causality }) =>
      (classification === 'pending' || references.length > 0) &&
      (causality.status !== 'compared' ||
        ['receipt', 'artifact'].includes(
          references[causality.referenceIndex]?.kind,
        )),
  );
export const EvidenceReviewSchema = z.object({
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  items: z.array(item).min(1).max(12),
});
export type EvidenceReview = z.infer<typeof EvidenceReviewSchema>;
