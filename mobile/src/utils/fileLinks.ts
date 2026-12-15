export type InlineToken =
  | { kind: 'text'; value: string }
  | { kind: 'strong'; children: InlineToken[] }
  | { kind: 'em'; children: InlineToken[] }
  | { kind: 'del'; children: InlineToken[] }
  | { kind: 'code'; value: string }
  | { kind: 'file_link'; label: string; path: string }
  | { kind: 'external_link'; label: string; href: string };

export type MessageBlock =
  | { kind: 'heading'; level: number; tokens: InlineToken[] }
  | { kind: 'paragraph'; tokens: InlineToken[] }
  | { kind: 'list'; items: InlineToken[][] }
  | { kind: 'ordered_list'; items: InlineToken[][] }
  | { kind: 'code_block'; language: string; code: string };

const FILE_EXT_PATTERN =
  /^(?:[\w.-]+\/)*[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|json|md|html|css|scss|sql|sh|yaml|yml|xml|plist|tps|go|mod|sum|lua|up|ll|s|asm|rs|wgsl|ksh|glsl|hlsl|swift|c|h|m|mm|cpp|hpp|java|kt|rb|po|pot|ps1|psm1|bat|cmd|toml|lock|ini|cfg|iss|vdf|conf|diff|patch|txt|png|jpg|jpeg|gif|webp|svg|ico|tex|mp3|wav|ogg|m4a|flac|aac|mp4|webm|mov|m4v)$/i;

export function looksLikeWorkspaceFile(candidate: string): boolean {
  const cleaned = candidate.trim().replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('..') || cleaned.startsWith('http://') || cleaned.startsWith('https://')) {
    return false;
  }
  return FILE_EXT_PATTERN.test(cleaned);
}

export function parseInlineTokens(line: string, depth = 0): InlineToken[] {
  const tokens: InlineToken[] = [];
  // Order matters: links -> inline code -> **bold** / __bold__ -> ~~strike~~ -> *italic*
  const tokenRe =
    /!?\[([^\]]+)\]\((workspace:\/\/|file:\/\/\/?|https?:\/\/)?([^)\s]+)\)|`([^`]+)`|\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|~~([\s\S]+?)~~|\*([^*\n]+?)\*/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIdx) {
      tokens.push({ kind: 'text', value: line.slice(lastIdx, match.index) });
    }
    if (match[1] !== undefined && match[3] !== undefined) {
      const label = match[1];
      const scheme = match[2];
      const rawTarget = match[3];
      if (scheme === 'http://' || scheme === 'https://') {
        tokens.push({ kind: 'external_link', label, href: `${scheme}${rawTarget}` });
      } else {
        let target = rawTarget.replace(/^\/+/, '');
        try { target = decodeURIComponent(target); } catch { /* Keep a literal percent sign. */ }
        if (scheme || looksLikeWorkspaceFile(target)) {
          tokens.push({ kind: 'file_link', label, path: target });
        } else {
          tokens.push({ kind: 'text', value: match[0] });
        }
      }
    } else if (match[4] !== undefined) {
      const code = match[4];
      if (looksLikeWorkspaceFile(code)) {
        const clean = code.replace(/^\/+/, '');
        const label = clean.split('/').pop() ?? clean;
        tokens.push({ kind: 'file_link', label, path: clean });
      } else {
        tokens.push({ kind: 'code', value: code });
      }
    } else if (match[5] !== undefined || match[6] !== undefined) {
      const inner = match[5] ?? match[6] ?? '';
      tokens.push({
        kind: 'strong',
        children: depth < 2 ? parseInlineTokens(inner, depth + 1) : [{ kind: 'text', value: inner }]
      });
    } else if (match[7] !== undefined) {
      const inner = match[7];
      tokens.push({
        kind: 'del',
        children: depth < 2 ? parseInlineTokens(inner, depth + 1) : [{ kind: 'text', value: inner }]
      });
    } else if (match[8] !== undefined) {
      const inner = match[8];
      tokens.push({
        kind: 'em',
        children: depth < 2 ? parseInlineTokens(inner, depth + 1) : [{ kind: 'text', value: inner }]
      });
    }
    lastIdx = match.index + match[0].length;
  }

  if (lastIdx < line.length) {
    tokens.push({ kind: 'text', value: line.slice(lastIdx) });
  }
  return tokens;
}

export function parseRichMessage(markdown: string): MessageBlock[] {
  const blocks: MessageBlock[] = [];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Always consume a fence, including incomplete info strings while streaming.
    // Paragraphs stop at this same prefix, so a narrower match can stall the parser.
    if (line.trim().startsWith('```')) {
      const lang = line.trim().slice(3).trim().split(/\s+/, 1)[0] || 'text';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push({ kind: 'code_block', language: lang, code: codeLines.join('\n') });
      continue;
    }

    // Markdown heading
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      blocks.push({
        kind: 'heading',
        level: headingMatch[1].length,
        tokens: parseInlineTokens(headingMatch[2].trim())
      });
      i += 1;
      continue;
    }

    // Bullet list
    if (/^\s*[-*]\s+/.test(line)) {
      const items: InlineToken[][] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(parseInlineTokens(lines[i].replace(/^\s*[-*]\s+/, '')));
        i += 1;
      }
      blocks.push({ kind: 'list', items });
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: InlineToken[][] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(parseInlineTokens(lines[i].replace(/^\s*\d+\.\s+/, '')));
        i += 1;
      }
      blocks.push({ kind: 'ordered_list', items });
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^```/.test(lines[i].trim()) &&
      !/^#{1,4}\s+/.test(lines[i].trim()) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({ kind: 'paragraph', tokens: parseInlineTokens(paraLines.join(' ')) });
  }

  return blocks;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
