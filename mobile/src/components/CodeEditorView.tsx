import { useEffect, useRef, useState } from 'react';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, undo, redo } from '@codemirror/commands';
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import { json } from '@codemirror/lang-json';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { markdown } from '@codemirror/lang-markdown';
import { sql } from '@codemirror/lang-sql';
import { lua } from '@codemirror/legacy-modes/mode/lua';
import { go } from '@codemirror/legacy-modes/mode/go';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { yaml } from '@codemirror/legacy-modes/mode/yaml';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { rust } from '@codemirror/legacy-modes/mode/rust';
import { swift } from '@codemirror/legacy-modes/mode/swift';
import { ruby } from '@codemirror/legacy-modes/mode/ruby';
import { diff } from '@codemirror/legacy-modes/mode/diff';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { c, cpp, java, kotlin } from '@codemirror/legacy-modes/mode/clike';
import { xml } from '@codemirror/legacy-modes/mode/xml';
import { powerShell } from '@codemirror/legacy-modes/mode/powershell';
import { upMode } from './upMode';
import { llvmMode } from './llvmMode';

interface CodeEditorViewProps {
  path: string;
  language?: string;
  initialContent: string;
  theme: 'light' | 'dark';
  onSave: (content: string) => Promise<void>;
}

const MOBILE_SYMBOLS = ['{', '}', '(', ')', '[', ']', '=>', ';', ':', '"', "'", '/', '  '];

const EXT_TO_LANG: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.py': 'python',
  '.json': 'json',
  '.css': 'css',
  '.scss': 'css',
  '.html': 'html',
  '.md': 'markdown',
  '.sql': 'sql',
  '.lua': 'lua',
  '.luacheckrc': 'lua',
  '.go': 'go',
  '.mod': 'go',
  '.up': 'up',
  '.ll': 'llvm',
  '.s': 'llvm',
  '.asm': 'llvm',
  '.sh': 'shell',
  '.bash': 'shell',
  '.zsh': 'shell',
  '.env': 'shell',
  '.conf': 'shell',
  '.bat': 'shell',
  '.cmd': 'shell',
  '.po': 'shell',
  '.pot': 'shell',
  '.ps1': 'powershell',
  '.psm1': 'powershell',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.lock': 'toml',
  '.ini': 'toml',
  '.cfg': 'toml',
  '.iss': 'toml',
  '.vdf': 'toml',
  '.rs': 'rust',
  '.wgsl': 'rust',
  '.ksh': 'c',
  '.glsl': 'c',
  '.hlsl': 'c',
  '.swift': 'swift',
  '.rb': 'ruby',
  '.c': 'c',
  '.h': 'c',
  '.m': 'c',
  '.mm': 'cpp',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.java': 'java',
  '.kt': 'kotlin',
  '.xml': 'xml',
  '.plist': 'xml',
  '.tps': 'xml',
  '.svg': 'xml',
  '.diff': 'diff',
  '.patch': 'diff'
};

const LANG_EXTENSIONS = {
  typescript: javascript({ typescript: true }),
  tsx: javascript({ typescript: true, jsx: true }),
  jsx: javascript({ jsx: true }),
  javascript: javascript(),
  python: python(),
  json: json(),
  css: css(),
  html: html(),
  markdown: markdown(),
  sql: sql(),
  up: StreamLanguage.define(upMode),
  llvm: StreamLanguage.define(llvmMode),
  powershell: StreamLanguage.define(powerShell),
  lua: StreamLanguage.define(lua),
  go: StreamLanguage.define(go),
  shell: StreamLanguage.define(shell),
  yaml: StreamLanguage.define(yaml),
  toml: StreamLanguage.define(toml),
  rust: StreamLanguage.define(rust),
  swift: StreamLanguage.define(swift),
  ruby: StreamLanguage.define(ruby),
  c: StreamLanguage.define(c),
  cpp: StreamLanguage.define(cpp),
  java: StreamLanguage.define(java),
  kotlin: StreamLanguage.define(kotlin),
  xml: StreamLanguage.define(xml),
  dockerfile: StreamLanguage.define(dockerFile),
  diff: StreamLanguage.define(diff)
};

export function inferLanguageFromPath(filePath: string): string | undefined {
  const base = (filePath.toLowerCase().split('/').pop() ?? '').trim();
  if (base === 'dockerfile') return 'dockerfile';
  if (base === 'makefile' || base === 'gnumakefile') return 'shell';
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? EXT_TO_LANG[base.slice(dot)] : undefined;
}

function languageExtension(lang?: string, filePath?: string) {
  const resolved = (lang && lang !== 'text' ? lang : inferLanguageFromPath(filePath ?? '')) as
    | keyof typeof LANG_EXTENSIONS
    | undefined;
  return resolved && LANG_EXTENSIONS[resolved] ? LANG_EXTENSIONS[resolved] : [];
}

const flatHighlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword], color: 'var(--code-keyword)', fontWeight: '500' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--code-string)' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--code-number)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: 'var(--code-comment)', fontStyle: 'italic' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.definition(tags.variableName)], color: 'var(--code-fn)' },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.macroName, tags.heading], color: 'var(--code-type)' },
  { tag: [tags.propertyName, tags.attributeName, tags.tagName, tags.labelName], color: 'var(--code-prop)' },
  { tag: [tags.operator, tags.meta, tags.special(tags.variableName)], color: 'var(--code-operator)' },
  { tag: [tags.strong], fontWeight: '700' },
  { tag: [tags.emphasis], fontStyle: 'italic' }
]);

const flatEditorTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--code-bg)',
    color: 'var(--text-primary)',
    fontFamily: 'var(--font-mono)',
    fontSize: '13px',
    height: '100%'
  },
  '.cm-content': {
    padding: '12px 0',
    caretColor: 'var(--accent)'
  },
  '.cm-gutters': {
    backgroundColor: 'var(--code-bg)',
    color: 'var(--code-gutter)',
    border: 'none',
    paddingLeft: '6px'
  },
  '.cm-activeLine': {
    backgroundColor: 'var(--accent-soft)'
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'transparent',
    color: 'var(--text-primary)'
  },
  '&.cm-focused': {
    outline: 'none'
  }
});

export function CodeEditorView({
  path,
  language,
  initialContent,
  theme,
  onSave
}: CodeEditorViewProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [content, setContent] = useState(initialContent);
  const [savedContent, setSavedContent] = useState(initialContent);
  const [wrap, setWrap] = useState(true);
  const [saving, setSaving] = useState(false);

  const dirty = content !== savedContent;

  useEffect(() => {
    setContent(initialContent);
    setSavedContent(initialContent);
  }, [path, initialContent]);

  useEffect(() => {
    if (!hostRef.current) return;
    const state = EditorState.create({
      doc: content,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        syntaxHighlighting(flatHighlight),
        flatEditorTheme,
        languageExtension(language, path),
        ...(wrap ? [EditorView.lineWrapping] : []),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            setContent(update.state.doc.toString());
          }
        })
      ]
    });

    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Rebuild editor cleanly when path, wrap, or theme switches
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, language, wrap, theme]);

  const insertSymbol = (sym: string) => {
    const view = viewRef.current;
    if (!view) return;
    const { from, to } = view.state.selection.main;
    view.dispatch({
      changes: { from, to, insert: sym },
      selection: { anchor: from + sym.length }
    });
    view.focus();
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSave(content);
      setSavedContent(content);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="code-editor-wrap" data-testid="code-editor">
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '6px var(--gutter-x)',
          background: 'var(--bg-subtle)'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <button
            type="button"
            className="action-pill"
            aria-label="Undo"
            onClick={() => viewRef.current && undo(viewRef.current)}
          >
            <i className="ri-arrow-go-back-line" aria-hidden="true" />
          </button>
          <button
            type="button"
            className="action-pill"
            aria-label="Redo"
            onClick={() => viewRef.current && redo(viewRef.current)}
          >
            <i className="ri-arrow-go-forward-line" aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`action-pill ${wrap ? 'accent' : ''}`}
            aria-label="Toggle line wrap"
            onClick={() => setWrap((w) => !w)}
          >
            <i className="ri-text-wrap" aria-hidden="true" />
          </button>
        </div>

        <button
          type="button"
          className={`action-pill ${dirty ? 'accent' : ''}`}
          disabled={!dirty || saving}
          onClick={() => void handleSave()}
        >
          <i className="ri-save-3-line" aria-hidden="true" />
          <span>{saving ? 'Saving' : dirty ? 'Save' : 'Saved'}</span>
        </button>
      </div>

      <div ref={hostRef} className="code-editor-host" />

      <div className="code-symbol-bar" aria-label="Code symbols">
        {MOBILE_SYMBOLS.map((sym, idx) => (
          <button
            key={idx}
            type="button"
            className="symbol-key"
            onClick={() => insertSymbol(sym)}
          >
            {sym === '  ' ? 'TAB' : sym}
          </button>
        ))}
      </div>
    </div>
  );
}
