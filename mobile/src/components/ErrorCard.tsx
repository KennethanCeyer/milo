import { useState } from 'react';
import { formatErrorMessage } from '../utils/formatError';

interface ErrorCardProps {
  error: string;
  onRetry?: () => void;
  retrying?: boolean;
}

export function ErrorCard({ error, onRetry, retrying = false }: ErrorCardProps) {
  const [expanded, setExpanded] = useState(false);
  const { summary, detail } = formatErrorMessage(error);

  return (
    <div className="error-card" role="alert" data-testid="error-card">
      <div className="error-card-row">
        <i className="ri-error-warning-line error-card-icon" aria-hidden="true" />
        <span className="error-card-summary">{summary}</span>
        {detail && (
          <button
            type="button"
            className="error-detail-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            <span>{expanded ? 'Hide' : 'Details'}</span>
            <i
              className={`ri-arrow-down-s-line think-chevron ${expanded ? 'open' : ''}`}
              aria-hidden="true"
            />
          </button>
        )}
      </div>
      {expanded && detail && (
        <div className="error-card-detail mono" data-testid="error-detail">
          {detail}
        </div>
      )}
      {onRetry && (
        <div className="error-card-actions">
          <button type="button" className="error-retry-btn" onClick={onRetry} disabled={retrying}>
            <i className="ri-refresh-line" aria-hidden="true" />
            <span>Retry now</span>
          </button>
        </div>
      )}
    </div>
  );
}
