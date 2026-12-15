import type { ThinkingConfig } from '@google/genai';

export interface ModelOption {
  id: string;
  label: string;
  efforts: string[];
  defaultEffort: string;
  isDefault?: boolean;
}

export const isCodex = (model: string) => model === 'codex' || model.startsWith('codex:');
const slug = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function option(id: string, label: string, efforts: string[], defaultEffort?: string): ModelOption {
  const choices = [...new Set(efforts.filter(e => typeof e === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(e)))];
  if (!choices.length) choices.push('auto');
  return { id, label, efforts: choices, defaultEffort: defaultEffort && choices.includes(defaultEffort) ? defaultEffort : choices[0] };
}

interface CodexModel {
  model: string;
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
  defaultReasoningEffort?: string;
}

export function codexOptions(rows: CodexModel[]): ModelOption[] {
  return rows.filter(r => !r.hidden && typeof r.model === 'string' && slug.test(r.model)).map(r => ({
    ...option('codex:' + r.model, (r.displayName || r.model).replace(/^(GPT-[\d.]+)-/i, '$1 '),
      r.supportedReasoningEfforts?.map(e => e.reasoningEffort) ?? [], r.defaultReasoningEffort),
    isDefault: r.isDefault === true
  }));
}

// models.list currently exposes a thinking flag, but not levels for most Gemini models.
// https://ai.google.dev/gemini-api/docs/thinking#thinking-levels
export function geminiOption(id: string, label = id): ModelOption {
  const normal = ['low', 'medium', 'high'];
  const light = ['minimal', ...normal];
  if (/^gemini-4-(neon|hydrogen)$/.test(id)) return option(id, label, [...normal, 'xhigh'], 'high');
  if (/^gemini-(4-(carbon|argon)|3\.8-flash)$/.test(id)) return option(id, label, normal, 'medium');
  if (id === 'gemini-3.6-flash') return option(id, label, light, 'medium');
  if (id === 'gemini-3-flash-preview') return option(id, label, light, 'high');
  if (/^gemini-3\.(1|5)-flash-lite(-preview)?$/.test(id)) return option(id, label, light, 'minimal');
  if (id === 'gemini-3.1-pro-preview') return option(id, label, normal, 'high');
  if (id === 'gemini-2.5-pro') return option(id, label, [...normal, 'max'], 'medium');
  if (/^gemini-2\.5-flash(-lite)?$/.test(id)) return option(id, label, ['off', ...normal, 'max'], 'medium');
  return option(id, label, []);
}

interface GeminiModel {
  name: string;
  displayName?: string;
  supportedGenerationMethods?: string[];
  thinking?: boolean;
  supportedThinkingLevels?: string[];
  defaultThinkingLevel?: string;
}

export function geminiOptions(rows: GeminiModel[]) {
  const models: ModelOption[] = [];
  for (const row of rows) {
    const id = row.name.replace(/^models\//, '');
    if (!slug.test(id) || !id.startsWith('gemini-') || !row.supportedGenerationMethods?.includes('generateContent') ||
        /-(image|tts|audio|video|transcribe|nano-banana|robotics|computer-use|embedding|live)(-|$)/.test(id)) continue;
    const label = row.displayName || id;
    const levels = row.supportedThinkingLevels?.map(e => e.toLowerCase());
    models.push(row.thinking === false ? option(id, label, []) : levels?.length
      ? option(id, label, levels, row.defaultThinkingLevel?.toLowerCase()) : geminiOption(id, label));
  }
  return models.sort((a, b) => a.id === 'gemini-4-neon' ? -1 : b.id === 'gemini-4-neon' ? 1 :
    b.id.localeCompare(a.id, 'en', { numeric: true }));
}

export async function listGeminiModels(key: string) {
  const signal = AbortSignal.timeout(12_000);
  const rows: GeminiModel[] = [];
  let token: string | undefined;
  do {
    const url = new URL('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000');
    if (token) url.searchParams.set('pageToken', token);
    const response = await fetch(url, { headers: { 'x-goog-api-key': key }, signal, redirect: 'error' });
    if (!response.ok) throw new Error('Gemini model list unavailable');
    const data = await response.json() as { models: GeminiModel[]; nextPageToken?: string };
    rows.push(...data.models);
    token = data.nextPageToken;
  } while (token);
  return geminiOptions(rows);
}

export function geminiThinking(model: string, budget: number, effort?: string): ThinkingConfig | undefined {
  if (effort === 'auto') return undefined;
  if (model.startsWith('gemini-2.5-')) {
    const levels: Record<string, number> = { off: 0, low: 1024, medium: 4096, high: 10240, max: 24576 };
    const thinkingBudget = effort ? levels[effort] : budget;
    return { includeThoughts: thinkingBudget > 0, thinkingBudget };
  }
  const options = geminiOption(model);
  const legacy = budget >= 24576 ? 'xhigh' : budget >= 10240 ? 'high' : budget >= 4096 ? 'medium' : 'low';
  const level = effort ?? (options.efforts.includes(legacy) ? legacy : options.defaultEffort);
  if (level === 'auto') return undefined;
  return { includeThoughts: true, thinkingLevel: level.toUpperCase() as ThinkingConfig['thinkingLevel'] };
}
