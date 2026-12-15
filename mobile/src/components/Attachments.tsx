import { useEffect, useState } from 'react';
import { getStoredServerUrl } from '../api/client';

export const maxBytes = 10 * 1024 * 1024;

export async function encodeFiles(files: File[]) {
  return Promise.all(files.map(file => new Promise<{ name: string; data: string }>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, data: String(reader.result).split(',')[1] });
    reader.onerror = () => reject(new Error('Could not read the attachment. Choose it again.'));
    reader.readAsDataURL(file);
  })));
}

function DraftFile({ file, remove, disabled }: { file: File; remove: () => void; disabled: boolean }) {
  const [thumbnail, setThumbnail] = useState('');
  useEffect(() => {
    if (!file.type.startsWith('image/') || !URL.createObjectURL) return;
    const url = URL.createObjectURL(file);
    setThumbnail(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return (
    <button className="draft-file" type="button" aria-label={'Remove ' + file.name} onClick={remove} disabled={disabled}>
      {thumbnail ? <img src={thumbnail} alt="" /> : <i className="ri-file-line" />}
      <span>{file.name}</span><i className="ri-close-line" />
    </button>
  );
}

export function DraftFiles({ files, update, disabled }: { files: File[]; update: (files: File[]) => void; disabled: boolean }) {
  if (!files.length) return null;
  return <div className="draft-files">{files.map((f,i) =>
    <DraftFile key={f.name + f.lastModified + i} file={f} disabled={disabled} remove={() => update(files.filter((_,j) => j !== i))} />
  )}</div>;
}

export function WorkspaceImage({ path, label, open }: { path: string; label: string; open: (path: string) => void }) {
  const [failed, setFailed] = useState(false);
  return (
    <button type="button" className={failed ? 'file-link-chip' : 'inline-picture'} onClick={() => open(path)}
      aria-label={'Open ' + label} data-testid="llm-file-link">
      {failed ? label : <img loading="lazy" decoding="async" alt={label} onError={() => setFailed(true)}
        src={getStoredServerUrl() + '/api/files/content?path=' + encodeURIComponent(path) + '&raw=1'} />}
    </button>
  );
}
