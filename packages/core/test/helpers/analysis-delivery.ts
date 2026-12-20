import type { EvidenceReview } from '../../src/services/investigation/evidence-review';
export function analysisDelivery(text: string) {
  const evidenceReview: EvidenceReview = {
    sessionId: 'entry',
    turnId: 'turn',
    items: [
      {
        id: 'one',
        classification: 'pending',
        observation: 'Observed behavior',
        basis: 'Insufficient evidence',
        references: [],
        causality: { status: 'pending' },
      },
    ],
  };
  return { text, evidenceReview };
}
