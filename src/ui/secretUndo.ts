import { randomUUID } from 'node:crypto';
import type { SecretUndoSnapshot, SecretUndoStore } from './httpUtils.js';

const MAX_UNDO_ENTRIES = 25;

export function createSecretUndoStore(): SecretUndoStore {
  const entries = new Map<string, SecretUndoSnapshot>();
  return {
    push(profileName, snapshot) {
      const undoId = randomUUID();
      entries.set(undoId, { ...snapshot, profileName });
      while (entries.size > MAX_UNDO_ENTRIES) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey !== undefined) entries.delete(oldestKey);
      }
      return undoId;
    },
    peek(undoId, profileName) {
      const snapshot = entries.get(undoId);
      return snapshot && snapshot.profileName === profileName ? snapshot : undefined;
    },
    delete(undoId) {
      entries.delete(undoId);
    },
    take(undoId, profileName) {
      const snapshot = entries.get(undoId);
      if (!snapshot || snapshot.profileName !== profileName) return undefined;
      entries.delete(undoId);
      return snapshot;
    },
    clear() {
      entries.clear();
    },
  };
}
