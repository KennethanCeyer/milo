import fs from 'node:fs';
import path from 'node:path';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SessionsHomeView } from '../src/components/SessionsHomeView';
import type { ProjectRecord, SessionRecord } from '../src/api/client';

describe('Mobile CSS & layout regression guards (no badge wrapping, no stretched toast)', () => {
  const cssDir = path.resolve(__dirname, '../src/design-system');
  const cssFiles = fs.readdirSync(cssDir).filter((f) => f.endsWith('.css')).sort();
  const css = cssFiles.map((f) => fs.readFileSync(path.join(cssDir, f), 'utf8')).join('\n');

  it('enforces white-space: nowrap and flex-shrink: 0 across all badge, pill, chip, and queue status selectors', () => {
    const requiredNowrapSelectors = [
      '.wu-status-tag',
      '.status-tag',
      '.action-pill',
      '.effort-trigger-pill',
      '.nav-badge',
      '.twofa-chip',
      '.usage-filter-chip',
      '.concurrency-status-pill',
      '.empty-projects-count',
      '.security-scope-chip',
      '.queue-index'
    ];
    for (const sel of requiredNowrapSelectors) {
      expect(css, `Missing selector ${sel} in app.css`).toContain(sel);
    }
    const guardMatch = /\/\* Global single-line badge\/pill\/chip layout guards[\s\S]*?\{([\s\S]*?)\}/.exec(css);
    expect(guardMatch).not.toBeNull();
    expect(guardMatch![1]).toContain('white-space: nowrap');
    expect(guardMatch![1]).toContain('flex-shrink: 0');
  });

  it('prevents .toast-bar from stretching vertically when combined with wrapup .wu-toast', () => {
    const toastBlock = /\.toast-bar\s*\{([\s\S]*?)\}/.exec(css);
    expect(toastBlock).not.toBeNull();
    expect(toastBlock![1]).toContain('bottom: auto');
    expect(toastBlock![1]).toContain('height: auto');
  });

  it('ensures .session-row-title truncates cleanly without squishing or wrapping sibling queued badges', () => {
    const titleBlock = /\.session-row-title\s*\{([\s\S]*?)\}/.exec(css);
    expect(titleBlock).not.toBeNull();
    expect(titleBlock![1]).toContain('flex: 1');
    expect(titleBlock![1]).toContain('min-width: 0');
    expect(titleBlock![1]).toContain('text-overflow: ellipsis');
    expect(titleBlock![1]).toContain('white-space: nowrap');

    const proj: ProjectRecord = {
      id: 'prj_wrap',
      name: 'Very Long Project Name For Narrow Mobile Viewport Testing',
      directory: 'repos/very-long-project-name',
      createdAt: '2026-12-16T00:00:00Z',
      updatedAt: '2026-12-16T00:00:00Z'
    };
    const sessions: SessionRecord[] = [
      {
        id: 'ses_queued_wrap',
        projectId: proj.id,
        title: 'Exhaustively audit and fix every runnable snippet across narrow viewports without wrapping badges',
        taskCount: 3,
        runningCount: 0,
        queuedCount: 1,
        createdAt: '2026-12-16T00:00:00Z',
        updatedAt: '2026-12-16T00:00:00Z'
      }
    ];

    render(
      <SessionsHomeView
        projects={[proj]}
        sessions={sessions}
        onOpenSession={vi.fn()}
        onNewSession={vi.fn()}
        onNewProject={vi.fn()}
        onDeleteSession={vi.fn(async () => {})}
        onDeleteProject={vi.fn(async () => {})}
      />
    );

    const badge = screen.getByText('1 queued');
    const tag = badge.closest('.wu-status-tag');
    expect(tag).not.toBeNull();
    expect(tag!.className).toContain('wu-status-tag');
    expect(tag!.className).toContain('mono');
  });

  it('prevents top-bar, usage dimension bar, and federation summary header from overflowing on 320px-390px screens', () => {
    expect(css).toMatch(/@media\s*\(max-width:\s*360px\)\s*\{[\s\S]*?\.top-bar\s+\.icon-btn[\s\S]*?width:\s*29px/);
    expect(css).toMatch(/@media\s*\(max-width:\s*400px\)\s*\{[\s\S]*?\.usage-dimension-bar\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    const fedHeadBlock = /\.federation-summary-head\s*\{([\s\S]*?)\}/.exec(css);
    expect(fedHeadBlock).not.toBeNull();
    expect(fedHeadBlock![1]).toContain('flex-wrap: wrap');
    const fedMetricsBlock = /\.federation-summary-metrics\s*\{([\s\S]*?)\}/.exec(css);
    expect(fedMetricsBlock).not.toBeNull();
    expect(fedMetricsBlock![1]).toContain('flex-wrap: wrap');
  });
});
