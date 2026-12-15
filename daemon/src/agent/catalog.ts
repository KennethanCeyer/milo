import type { RuntimeKeyVault } from '../crypto/vault.js';
import type { QueueManager } from '../queue/manager.js';
import { listCodexModels } from './codex.js';
import { isCodex, listGeminiModels, type ModelOption } from './models.js';

type Source = 'gemini' | 'codex';
type Catalog = { models: ModelOption[]; stale: Source[] };

export class ModelCatalog {
  private cache: Record<Source, ModelOption[]> = { gemini: [], codex: [] };
  private pending?: Promise<Catalog>;
  private last?: Catalog;
  private updated = 0;

  read(vault: RuntimeKeyVault, queue: QueueManager, fingerprint: string, key?: string, force = false): Promise<Catalog> {
    if (this.pending) return this.pending;
    const age = Date.now() - this.updated;
    if (this.last && age < (force ? 10_000 : this.last.stale.length ? 60_000 : 3_600_000)) return Promise.resolve(this.last);
    // A running task owns the CLI refresh token. Never open a second copy.
    if (queue.isProcessing()) return Promise.resolve(this.last ?? { models: [], stale: ['gemini', 'codex'] });
    const locked = !vault.isUnlocked();
    if (locked) {
      if (!key) throw Object.assign(new Error('Unlock key required for model discovery'), { statusCode: 403 });
      vault.unlock(fingerprint, key);
    }
    try {
      const stale: Source[] = [];
      const refresh = async (source: Source, load: () => Promise<ModelOption[]>) => {
        try {
          const models = await load();
          if (!models.length) throw new Error('Empty catalog');
          this.cache[source] = models;
        } catch { stale.push(source); }
      };
      // Both loaders acquire their credentials synchronously before relocking.
      const loads = [refresh('gemini', () => listGeminiModels(vault.getDecryptedKey()))];
      if (vault.getStatus().codexConfigured) loads.push(refresh('codex', () => listCodexModels(vault.getCodexAuth())));
      this.pending = Promise.all(loads).then(() => {
        this.updated = Date.now();
        this.last = { models: [...this.cache.codex, ...this.cache.gemini], stale };
        return this.last;
      }).finally(() => { this.pending = undefined; });
      return this.pending;
    } finally {
      if (locked) vault.lock();
    }
  }

  validate(model: string, effort: unknown) {
    if (model === 'codex') return;
    const available = this.cache[isCodex(model) ? 'codex' : 'gemini'];
    const item = available.find(m => m.id === model);
    if (available.length && !item && isCodex(model)) throw new Error('Codex model unavailable. Refresh models.');
    if (effort !== undefined && (typeof effort !== 'string' || (item && !item.efforts.includes(effort)))) {
      throw new Error('Unsupported effort. Refresh models and choose a supported level.');
    }
  }
}
