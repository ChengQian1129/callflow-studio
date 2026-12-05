import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { TestStep } from '../types/ie';
import { recordBuildFlowEdit, transitionSequence, valuesEqual, type BuildFlowHistoryEntry } from '../utils/buildFlowHistory';
import type { Walkthrough } from '../utils/walkthrough';

type BuildContent = { sequence: TestStep[]; walkthroughs?: Walkthrough[] };

/** Only explicit editor actions enter history; lazy Truth loads keep using setSequence directly. */
export function useBuildFlowHistory(
  sequence: TestStep[],
  setSequence: Dispatch<SetStateAction<TestStep[]>>,
  workspaceKey: string,
  walkthroughs?: Walkthrough[],
  setWalkthroughs?: Dispatch<SetStateAction<Walkthrough[]>>,
) {
  const content = useRef<BuildContent>({ sequence, walkthroughs });
  content.current = { sequence, walkthroughs };
  const history = useRef<{ past: BuildFlowHistoryEntry<BuildContent>[]; future: BuildFlowHistoryEntry<BuildContent>[] }>({ past: [], future: [] });
  const [, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const clear = useCallback(() => {
    history.current = { past: [], future: [] };
    refresh();
  }, [refresh]);

  useEffect(clear, [clear, workspaceKey]);

  const commit = useCallback((after: BuildContent, coalesceKey?: string) => {
    const before = content.current;
    const past = recordBuildFlowEdit(history.current.past, before, after, { coalesceKey, timestamp: Date.now() });
    if (past === history.current.past) return;
    history.current = { past, future: [] };
    content.current = after;
    if (before.sequence !== after.sequence) setSequence(current => transitionSequence(before.sequence, after.sequence, current));
    if (before.walkthroughs !== after.walkthroughs && after.walkthroughs) setWalkthroughs?.(after.walkthroughs);
    refresh();
  }, [refresh, setSequence, setWalkthroughs]);

  const edit = useCallback((action: SetStateAction<TestStep[]>, coalesceKey?: string) => {
    const before = content.current;
    commit({ ...before, sequence: typeof action === 'function' ? action(before.sequence) : action }, coalesceKey);
  }, [commit]);

  const editWalkthroughs = useCallback((action: SetStateAction<Walkthrough[]>, coalesceKey?: string) => {
    if (!setWalkthroughs) return;
    const before = content.current;
    commit({ ...before, walkthroughs: typeof action === 'function' ? action(before.walkthroughs ?? []) : action }, coalesceKey);
  }, [commit, setWalkthroughs]);

  const replay = useCallback((direction: 'undo' | 'redo') => {
    const { past, future } = history.current;
    const stack = direction === 'undo' ? past : future;
    const entry = stack[stack.length - 1];
    if (!entry) return;
    const source = direction === 'undo' ? entry.after : entry.before;
    const target = direction === 'undo' ? entry.before : entry.after;
    // Keep lazy details on occurrences removed by this replay, so redo restores them too.
    const currentById = new Map(content.current.sequence.map(step => [step.id, step]));
    const targetIds = new Set(target.sequence.map(step => step.id));
    const retainedSource = { ...source, sequence: source.sequence.map(step =>
      targetIds.has(step.id) ? step : currentById.get(step.id) || step) };
    const retained = { ...entry, coalesceKey: undefined,
      ...(direction === 'undo' ? { after: retainedSource } : { before: retainedSource }) };
    history.current = direction === 'undo'
      ? { past: past.slice(0, -1), future: [...future, retained] }
      : { past: [...past, retained], future: future.slice(0, -1) };
    const current = content.current;
    content.current = {
      sequence: source.sequence === target.sequence ? current.sequence : transitionSequence(source.sequence, target.sequence, current.sequence),
      walkthroughs: source.walkthroughs === target.walkthroughs ? current.walkthroughs : target.walkthroughs,
    };
    if (source.sequence !== target.sequence) setSequence(previous => transitionSequence(source.sequence, target.sequence, previous));
    if (source.walkthroughs !== target.walkthroughs) setWalkthroughs?.(target.walkthroughs ?? []);
    refresh();
  }, [refresh, setSequence, setWalkthroughs]);

  const undo = useCallback(() => replay('undo'), [replay]);
  const redo = useCallback(() => replay('redo'), [replay]);
  const breakCoalescing = useCallback(() => {
    const last = history.current.past[history.current.past.length - 1];
    if (last) last.coalesceKey = undefined;
  }, []);

  const editStep = useCallback((id: string, updated: TestStep) => {
    const original = content.current.sequence.find(step => step.id === id);
    if (!original) return;
    const fields = [...new Set([...Object.keys(original), ...Object.keys(updated)])]
      .filter(key => !valuesEqual((original as unknown as Record<string, unknown>)[key],
        (updated as unknown as Record<string, unknown>)[key])).sort();
    if (!fields.length) return;
    const coalesceKey = fields.includes('readingGroup') ? undefined : `${id}:${fields.join(',')}`;
    edit(previous => previous.map(step => step.id === id ? updated : step), coalesceKey);
  }, [edit]);

  return { edit, editStep, editWalkthroughs, undo, redo, clear, breakCoalescing,
    canUndo: history.current.past.length > 0, canRedo: history.current.future.length > 0 };
}
