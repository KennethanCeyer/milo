import { TapButton } from './TapButton';
import { lazy, Suspense, useEffect, useState } from 'react';
import type { DaemonApiClient, WorkspaceEntry } from '../api/client';
import { formatBytes } from '../utils/fileLinks';
import { AudioPlayer, ImageViewer, VideoPlayer } from './MediaViewers';

const CodeEditorView = lazy(() => import('./CodeEditorView').then((m) => ({ default: m.CodeEditorView })));

interface ExplorerViewProps {
  api: DaemonApiClient;
  theme: 'light' | 'dark';
  requestedFilePath: string | null;
  onClearRequestedFile: () => void;
  onToast: (message: string) => void;
}

function entryIcon(kind: WorkspaceEntry['kind']): string {
  switch (kind) {
    case 'directory':
      return 'ri-folder-3-line';
    case 'code':
    case 'text':
      return 'ri-code-s-slash-line';
    case 'image':
      return 'ri-image-2-line';
    case 'audio':
      return 'ri-volume-up-line';
    case 'video':
      return 'ri-film-line';
    default:
      return 'ri-file-line';
  }
}

export function ExplorerView({
  api,
  theme,
  requestedFilePath,
  onClearRequestedFile,
  onToast
}: ExplorerViewProps) {
  const [cwd, setCwd] = useState('');
  const [query, setQuery] = useState('');
  const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
  const [loading, setLoading] = useState(false);

  const [openFile, setOpenFile] = useState<WorkspaceEntry | null>(null);
  const [textContent, setTextContent] = useState<string>('');
  const [loadingFile, setLoadingFile] = useState(false);

  const loadDir = async (dirPath: string, search = '') => {
    setLoading(true);
    try {
      const res = await api.listFiles(dirPath, search.trim() || undefined);
      setEntries(res.entries);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to load files');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadDir(cwd, query);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, query]);

  const openEntry = async (entry: WorkspaceEntry) => {
    if (entry.kind === 'directory') {
      setQuery('');
      setCwd(entry.path);
      return;
    }
    setLoadingFile(true);
    setOpenFile(entry);
    try {
      if (entry.kind === 'code' || entry.kind === 'text') {
        const res = await api.readTextFile(entry.path);
        setOpenFile(res.entry);
        setTextContent(res.content);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to open file');
      setOpenFile(null);
    } finally {
      setLoadingFile(false);
    }
  };

  useEffect(() => {
    if (!requestedFilePath) return;
    let active = true;
    (async () => {
      setLoadingFile(true);
      try {
        const { entry } = await api.statFile(requestedFilePath);
        if (!active) return;
        if (entry.kind === 'directory') {
          setCwd(entry.path);
          setOpenFile(null);
        } else {
          await openEntry(entry);
        }
      } catch (err) {
        if (active) {
          onToast(err instanceof Error ? err.message : `Cannot open ${requestedFilePath}`);
        }
      } finally {
        if (active) {
          setLoadingFile(false);
          onClearRequestedFile();
        }
      }
    })();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedFilePath]);

  // Render active file viewer
  if (openFile) {
    const mediaSrc = api.mediaUrl(openFile.path);
    return (
      <div className="viewer-shell" data-testid="file-viewer">
        <div className="viewer-header">
          <div className="viewer-title-group">
            <TapButton
              type="button"
              className="icon-btn"
              aria-label="Back to files"
              onClick={() => setOpenFile(null)}
            >
              <i className="ri-arrow-left-s-line" aria-hidden="true" />
            </TapButton>
            <span className="viewer-filename">{openFile.path}</span>
          </div>
          <span className="status-tag mono">{openFile.language ?? openFile.kind}</span>
        </div>

        <div className="viewer-content">
          {loadingFile ? (
            <div className="media-stage">
              <span style={{ color: 'var(--text-tertiary)', fontSize: 'var(--text-sm)' }}>Loading...</span>
            </div>
          ) : openFile.kind === 'image' ? (
            <ImageViewer src={mediaSrc} name={openFile.name} />
          ) : openFile.kind === 'audio' ? (
            <AudioPlayer src={mediaSrc} name={openFile.name} />
          ) : openFile.kind === 'video' ? (
            <VideoPlayer src={mediaSrc} name={openFile.name} />
          ) : openFile.kind === 'code' || openFile.kind === 'text' ? (
            <Suspense
              fallback={
                <div className="media-stage">
                  <span style={{ color: 'var(--text-tertiary)', fontSize: 'var(--text-sm)' }}>Loading editor...</span>
                </div>
              }
            >
              <CodeEditorView
                path={openFile.path}
                language={openFile.language}
                initialContent={textContent}
                theme={theme}
                onSave={async (next) => {
                  await api.saveTextFile(openFile.path, next);
                  setTextContent(next);
                  onToast('Saved');
                }}
              />
            </Suspense>
          ) : (
            <div className="media-stage">
              <i className="ri-file-line" style={{ fontSize: '32px', color: 'var(--text-tertiary)' }} aria-hidden="true" />
              <span className="mono" style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>
                {openFile.name} ({formatBytes(openFile.size)})
              </span>
            </div>
          )}
        </div>
      </div>
    );
  }

  const segments = cwd ? cwd.split('/') : [];

  return (
    <div data-testid="explorer-view">
      <div className="explorer-toolbar">
        <div className="search-field">
          <i className="ri-search-line" aria-hidden="true" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search files..."
            aria-label="Search files"
          />
          {query && (
            <button type="button" className="icon-btn" aria-label="Clear search" onClick={() => setQuery('')}>
              <i className="ri-close-line" aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="breadcrumb-bar" aria-label="Breadcrumb">
          <TapButton
            type="button"
            className={`crumb-btn ${cwd === '' ? 'current' : ''}`}
            quiet={cwd === ''}
            onClick={() => setCwd('')}
          >
            Workspace
          </TapButton>
          {segments.map((seg, idx) => {
            const target = segments.slice(0, idx + 1).join('/');
            const isLast = idx === segments.length - 1;
            return (
              <span key={target} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                <i className="ri-arrow-right-s-line" style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
                <TapButton
                  type="button"
                  className={`crumb-btn ${isLast ? 'current' : ''}`}
                  quiet={isLast}
                  onClick={() => setCwd(target)}
                >
                  {seg}
                </TapButton>
              </span>
            );
          })}
        </div>
      </div>

      <div className="file-list">
        {loading && entries.length === 0 ? (
          <div style={{ padding: '24px 0', color: 'var(--text-tertiary)', fontSize: 'var(--text-sm)' }}>
            Loading...
          </div>
        ) : entries.length === 0 ? (
          <div style={{ padding: '24px 0', color: 'var(--text-tertiary)', fontSize: 'var(--text-sm)' }}>
            No files found
          </div>
        ) : (
          entries.map((entry) => (
            <TapButton
              key={entry.path}
              type="button"
              className="file-row"
              data-testid={`file-row-${entry.name}`}
              onClick={() => void openEntry(entry)}
            >
              <i
                className={`${entryIcon(entry.kind)} file-row-icon ${entry.kind === 'directory' ? 'directory' : ''}`}
                aria-hidden="true"
              />
              <span className="file-row-name">{entry.name}</span>
              <span className="file-row-meta">
                {entry.kind === 'directory' ? '' : formatBytes(entry.size)}
              </span>
            </TapButton>
          ))
        )}
      </div>
    </div>
  );
}
