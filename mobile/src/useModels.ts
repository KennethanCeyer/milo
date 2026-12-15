import { useCallback, useEffect, useRef, useState } from 'react';
import type { DaemonApiClient, TaskRecord } from './api/client';
import { isCodex, legacyBudgets, type ModelCatalog, type ModelOption } from './utils/formatError';

const modelKey = 'milo_model_v1';
const preferenceKey = (id: string) => 'milo_effort_v2:' + id;
const auto = ['auto'];
const fallback: ModelOption[] = [
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }
];

// Restrict the two pickers only. History and API clients keep their original model IDs.
export function meetsModelMinimum(id: string) {
  const version = /^(gemini|codex:gpt)-(\d+)(?:\.(\d+))?(?:[.-]|$)/i.exec(id);
  if (!version) return false;
  const major = Number(version[2]);
  if (version[1].toLowerCase() === 'gemini') return major >= 4;
  return major > 6 || (major === 6 && Number(version[3] ?? 0) >= 3);
}

function resolveSelection(id: string, models: ModelOption[]) {
  if (meetsModelMinimum(id)) return id;
  const codex = isCodex(id);
  const choices = models.filter(m => isCodex(m.id) === codex);
  const preferred = codex ? 'codex:gpt-6.3-astra' : 'gemini-4-neon';
  return (choices.find(m => m.isDefault) ?? choices.find(m => m.id === preferred) ?? choices[0])?.id ?? preferred;
}

export function useModels(api: DaemonApiClient) {
  const [selected, setSelected] = useState(() => localStorage.getItem(modelKey) || 'gemini-4-neon');
  const [catalog, setCatalog] = useState<ModelCatalog>({ models: fallback, stale: [] });
  const [loading, setLoading] = useState(true);
  const [preferences, setPreferences] = useState<Record<string, string>>({});
  const [legacy] = useState(() => {
    const id = localStorage.getItem(modelKey) || 'gemini-4-neon';
    const level = localStorage.getItem('milo_effort_v1');
    return { id, level: level === 'max' && !id.startsWith('gemini-2.5-') ? 'xhigh' : level };
  });
  const last = useRef(0);
  const refresh = useCallback(async (force = false) => {
    if (!force && Date.now() - last.current < 60_000) return;
    last.current = Date.now();
    setLoading(true);
    try {
      const { models: available, stale } = await api.getModels(force);
      const models = available.filter(m => meetsModelMinimum(m.id));
      // A temporary failure of one provider must not remove the other provider.
      setCatalog(prev => ({
        models: [...models, ...prev.models.filter(m => {
          const codex = isCodex(m.id);
          return stale.includes(codex ? 'codex' : 'gemini') && !models.some(n => isCodex(n.id) === codex);
        })], stale
      }));
    } catch {
      setCatalog(prev => ({ ...prev, stale: ['codex', 'gemini'] }));
    } finally { setLoading(false); }
  }, [api]);

  useEffect(() => {
    const sync = () => { if (!document.hidden) void refresh(); };
    void refresh();
    document.addEventListener('visibilitychange', sync);
    const timer = window.setInterval(sync, 15 * 60_000);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      clearInterval(timer);
    };
  }, [refresh]);

  const { models, stale } = catalog;
  const model = resolveSelection(selected, models);
  const current = models.find(m => m.id === model);
  const efforts = current?.efforts ?? auto;
  const saved = preferences[model] ?? localStorage.getItem(preferenceKey(model)) ??
    (selected === legacy.id ? legacy.level : null);
  useEffect(() => {
    if (loading || !current || !legacy.level || selected !== legacy.id) return;
    if (efforts.includes(legacy.level) && !localStorage.getItem(preferenceKey(model))) {
      localStorage.setItem(preferenceKey(model), legacy.level);
    }
    localStorage.removeItem('milo_effort_v1');
  }, [current, efforts, legacy, loading, model, selected]);
  const effort = saved && efforts.includes(saved) ? saved : current?.defaultEffort ?? 'auto';

  const select = useCallback((id: string) => {
    setSelected(id);
    localStorage.setItem(modelKey, id);
  }, []);
  const remember = useCallback((id: string, next: string) => {
    setPreferences(previous => ({ ...previous, [id]: next }));
    localStorage.setItem(preferenceKey(id), next);
  }, []);
  const reuse = useCallback((task: TaskRecord) => {
    const id = resolveSelection(task.model, models);
    select(id);
    const level = task.effort ?? (isCodex(id) && task.thinkingBudget >= 24576 ? 'xhigh' :
      Object.keys(legacyBudgets).find(key => legacyBudgets[key] === task.thinkingBudget));
    if (level && models.find(m => m.id === id)?.efforts.includes(level)) remember(id, level);
  }, [select, remember, models]);

  return { models, model, current, efforts, effort, loading, stale, refresh, select, reuse,
    changeEffort: (next: string) => remember(model, next) };
}
