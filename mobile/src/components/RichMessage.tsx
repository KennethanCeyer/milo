import { WorkspaceImage } from './Attachments';
import { useState } from 'react';
import { parseRichMessage, type InlineToken } from '../utils/fileLinks';

interface RichMessageProps {
  content: string;
  onOpenFile: (path: string) => void;
}

function fileIconClass(path: string): string {
  const lower = path.toLowerCase();
  if (/\.(png|jpg|jpeg|gif|webp|svg|tex)$/.test(lower)) return 'ri-image-2-line';
  if (/\.(mp3|wav|ogg|m4a|flac|aac)$/.test(lower)) return 'ri-volume-up-line';
  if (/\.(mp4|webm|mov|m4v)$/.test(lower)) return 'ri-film-line';
  return 'ri-file-code-line';
}

function InlineTokens({
  tokens,
  onOpenFile
}: {
  tokens: InlineToken[];
  onOpenFile: (path: string) => void;
}) {
  const images = tokens.filter((token): token is Extract<InlineToken, { kind: 'file_link' }> =>
    token.kind === 'file_link' && /\.(png|jpe?g|gif|webp|svg|tex)$/i.test(token.path));
  return (
    <>
      {tokens.map((tok, i) => {
        if (tok.kind === 'file_link') {
          if (images.length === tokens.length) return null;
          return (
            <button
              key={`${tok.path}-${i}`}
              type="button"
              className="file-link-chip"
              data-testid="llm-file-link"
              onClick={() => onOpenFile(tok.path)}
            >
              <i className={fileIconClass(tok.path)} aria-hidden="true" />
              <span>{tok.label}</span>
            </button>
          );
        }
        if (tok.kind === 'external_link') {
          return (
            <a
              key={`${tok.href}-${i}`}
              href={tok.href}
              target="_blank"
              rel="noopener noreferrer"
              className="external-link"
            >
              {tok.label}
            </a>
          );
        }
        if (tok.kind === 'code') {
          return (
            <code key={i} className="inline-code">
              {tok.value}
            </code>
          );
        }
        if (tok.kind === 'strong') {
          return (
            <strong key={i}>
              <InlineTokens tokens={tok.children} onOpenFile={onOpenFile} />
            </strong>
          );
        }
        if (tok.kind === 'em') {
          return (
            <em key={i}>
              <InlineTokens tokens={tok.children} onOpenFile={onOpenFile} />
            </em>
          );
        }
        if (tok.kind === 'del') {
          return (
            <del key={i}>
              <InlineTokens tokens={tok.children} onOpenFile={onOpenFile} />
            </del>
          );
        }
        return <span key={i}>{tok.value}</span>;
      })}
      {images.map((image, i) => <WorkspaceImage key={image.path + i} path={image.path} label={image.label} open={onOpenFile} />)}
    </>
  );
}

function CodeFence({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // Clipboard unavailable in some contexts
    }
  };

  return (
    <div className="code-fence">
      <div className="code-fence-header">
        <span>{language}</span>
        <button type="button" className="action-pill" onClick={() => void handleCopy()}>
          <i className={copied ? 'ri-check-line' : 'ri-file-copy-line'} aria-hidden="true" />
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function RichMessage({ content, onOpenFile }: RichMessageProps) {
  if (!content.trim()) return null;
  const blocks = parseRichMessage(content);

  return (
    <div className="answer-block" data-testid="rich-message">
      {blocks.map((block, idx) => {
        if (block.kind === 'code_block') {
          return <CodeFence key={idx} language={block.language} code={block.code} />;
        }
        if (block.kind === 'heading') {
          return (
            <div key={idx} className={`answer-heading level-${block.level}`}>
              <InlineTokens tokens={block.tokens} onOpenFile={onOpenFile} />
            </div>
          );
        }
        if (block.kind === 'list') {
          return (
            <ul key={idx}>
              {block.items.map((item, j) => (
                <li key={j}>
                  <InlineTokens tokens={item} onOpenFile={onOpenFile} />
                </li>
              ))}
            </ul>
          );
        }
        if (block.kind === 'ordered_list') {
          return (
            <ol key={idx}>
              {block.items.map((item, j) => (
                <li key={j}>
                  <InlineTokens tokens={item} onOpenFile={onOpenFile} />
                </li>
              ))}
            </ol>
          );
        }
        return (
          <p key={idx}>
            <InlineTokens tokens={block.tokens} onOpenFile={onOpenFile} />
          </p>
        );
      })}
    </div>
  );
}
