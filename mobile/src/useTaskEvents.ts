import { useCallback, useEffect, useRef, useState } from 'react';
import type { DaemonApiClient, TaskEventRecord, TaskRecord } from './api/client';
import { streamFeedback } from './utils/haptics';
import { mergeEvents } from './utils/taskStream';

type EventMap = Record<string, TaskEventRecord[]>;

export function useTaskEvents(api: DaemonApiClient, visible: TaskRecord[]) {
  const [events, setEvents] = useState<EventMap>({});
  const pending = useRef<EventMap>({});
  const timer = useRef<number | undefined>(undefined);
  const loaded = useRef(new Map<string, string>());
  const [generation, setGeneration] = useState(0);

  const [feedback] = useState(streamFeedback);
  const visibleIds = useRef(new Set<string>());
  useEffect(() => { visibleIds.current = new Set(visible.map(t => t.id)); }, [visible]);

  const flush = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    const batch = pending.current;
    pending.current = {};
    setEvents((prev) => {
      let next = prev;
      for (const [id, added] of Object.entries(batch)) {
        const merged = mergeEvents(prev[id], added);
        if (merged !== prev[id]) {
          if (next === prev) next = { ...prev };
          next[id] = merged;
        }
      }
      return next;
    });
  }, []);

  const receive = useCallback(({ taskId, event }: { taskId: string; event: TaskEventRecord }) => {
    if (visibleIds.current.has(taskId)) feedback(taskId, event);
    (pending.current[taskId] ??= []).push(event);
    // Group token bursts, but commit the tail immediately at each status boundary.
    if (event.type === 'status') flush();
    else if (timer.current === undefined) timer.current = window.setTimeout(flush, 40);
  }, [flush, feedback]);

  useEffect(() => () => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    pending.current = {};
  }, []);

  // Fetch history only for the open session. Reconcile once on completion even
  // if the connection dropped just before the last few deltas arrived.
  useEffect(() => {
    for (const task of visible) {
      const terminal = task.status !== 'queued' && task.status !== 'running';
      const key = terminal || task.status === 'queued' ? task.status : task.status + '-' + generation;
      if (loaded.current.get(task.id) === key) continue;
      loaded.current.set(task.id, key);
      void api.getTaskDetail(task.id).then(({ task: detail }) => {
        setEvents((prev) => {
          const merged = mergeEvents(prev[task.id], detail.events);
          return merged === prev[task.id] ? prev : { ...prev, [task.id]: merged };
        });
      }).catch(() => {
        if (loaded.current.get(task.id) === key) loaded.current.delete(task.id);
      });
    }
  }, [api, visible, generation]);

  const reconcile = useCallback(() => setGeneration((n) => n + 1), []);
  return { events, receive, reconcile };
}
