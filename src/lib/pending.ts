import type { PendingCredential } from './types';

export const PENDING_TTL_MS = 5 * 60 * 1000;
export type PendingResponse = {
  type: 'qf.pending';
  generation: string;
  pending: Pick<PendingCredential, 'id' | 'origin' | 'username' | 'generation' | 'createdAt'> | null;
  existing?: { id: string };
  reason?: 'blacklisted' | 'unchanged';
};
