export interface ModelOption {
  id: string;
  label: string;
  efforts: string[];
  defaultEffort: string;
  isDefault?: boolean;
}

export interface ModelCatalog {
  models: ModelOption[];
  stale: string[];
}

export const isCodex = (id: string) => id === 'codex' || id.startsWith('codex:');
export function modelLabel(id: string) {
  if (id === 'codex') return 'Codex';
  return id.replace(/^codex:/, '').replace(/^gpt-/, 'GPT-').replace(/^gemini-/, '')
    .replace(/([a-z0-9])-/g, '$1 ').replace(/\b[a-z]/g, c => c.toUpperCase());
}

export function effortLabel(id: string) {
  return id === 'xhigh' ? 'XHigh' : id.charAt(0).toUpperCase() + id.slice(1);
}

// Compatibility for tasks saved before the named effort field existed.
export const legacyBudgets: Record<string, number> = {
  off: 0, low: 1024, medium: 4096, high: 10240, max: 24576
};

export interface FormattedError {
  summary: string;
  detail: string | null;
}

/**
 * Unwraps nested JSON / HTTP errors into a clean human-readable summary
 * plus optional technical detail so raw JSON blobs are never dumped into the UI.
 */
export function formatErrorMessage(raw: string): FormattedError {
  let extracted = raw.trim();
  let code: number | null = null;

  for (let depth = 0; depth < 3; depth++) {
    if (!extracted.startsWith('{')) break;
    try {
      const parsed = JSON.parse(extracted) as {
        error?: { message?: string; code?: number; status?: string };
        message?: string;
      };
      if (parsed.error?.code) {
        code = parsed.error.code;
      }
      if (parsed.error?.message) {
        extracted = parsed.error.message.trim();
        continue;
      }
      if (parsed.message) {
        extracted = parsed.message.trim();
        continue;
      }
      break;
    } catch {
      break;
    }
  }

  const normalized = extracted.replace(/\s+/g, ' ').trim();
  const lower = normalized.toLowerCase();

  let summary: string;
  if (lower.includes('thought_signature') || lower.includes('invalid_argument') || code === 400) {
    summary = '모델 요청 형식 오류가 발생했습니다.';
  } else if (lower.includes('vault') || lower.includes('unlock') || lower.includes('certificate') || code === 403) {
    summary = '인증서 또는 키 잠금 해제가 필요합니다.';
  } else if (lower.includes('rate') || lower.includes('quota') || lower.includes('429') || code === 429) {
    summary = '요청 한도를 초과했습니다. 잠시 후 다시 시도해 주세요.';
  } else if (lower.includes('cancelled') || lower.includes('aborted')) {
    summary = '작업이 취소되었습니다.';
  } else if (lower.includes('network') || lower.includes('failed to fetch') || lower.includes('fetch failed') || lower.includes('econnreset') || lower.includes('etimedout')) {
    summary = '네트워크 연결이 일시적으로 끊겼습니다. 다시 시도해 주세요.';
  } else if (lower.includes('without generating a text response') || lower.includes('without generating a summary')) {
    summary = '모델이 최종 응답을 생성하지 못했습니다. 다시 시도해 주세요.';
  } else if (normalized.length <= 90 && !normalized.includes('{')) {
    summary = normalized;
  } else {
    summary = code ? `작업 처리 중 오류가 발생했습니다 (${code}).` : '작업 처리 중 오류가 발생했습니다.';
  }

  const detail = normalized && normalized !== summary ? normalized : null;
  return { summary, detail };
}
