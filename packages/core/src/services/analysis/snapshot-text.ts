import { z } from 'zod';

export const snapshotTextSchema = z.object({
  bugId: z.string().trim().min(1).max(250),
  serialNumber: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,49}$/),
  subject: z.string().trim().min(1).max(500),
  descriptionText: z.string().max(200_000),
  observedBehavior: z.string().max(200_000).optional(),
});
