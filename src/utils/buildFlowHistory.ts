import type { TestStep } from '../types/ie';

export interface BuildFlowHistoryEntry<State = TestStep[]> {
  before: State;
  after: State;
  coalesceKey?: string;
  timestamp: number;
}

export const BUILD_FLOW_HISTORY_LIMIT = 80;
export const BUILD_FLOW_HISTORY_COALESCE_MS = 800;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

const isIdentifiedArray = (value: unknown): value is Array<Record<string, unknown> & { id: string }> =>
  Array.isArray(value) && value.every(item => isRecord(item) && typeof item.id === 'string');

export function valuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length
      && left.every((item, index) => valuesEqual(item, right[index]));
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length
    && leftKeys.every(key => Object.prototype.hasOwnProperty.call(right, key) && valuesEqual(left[key], right[key]));
}

function preserveUntrackedItems<T extends { id: string }>(ordered: T[], current: T[], trackedIds: Set<string>): T[] {
  const result = [...ordered];
  const indexById = () => new Map(result.map((item, index) => [item.id, index]));
  const extras = current.filter(item => !trackedIds.has(item.id));

  for (const extra of extras) {
    const currentIndex = current.findIndex(item => item.id === extra.id);
    const following = current.slice(currentIndex + 1).find(item => indexById().has(item.id));
    if (following) {
      result.splice(indexById().get(following.id)!, 0, extra);
      continue;
    }
    const preceding = current.slice(0, currentIndex).reverse().find(item => indexById().has(item.id));
    const precedingIndex = preceding ? indexById().get(preceding.id)! : result.length - 1;
    result.splice(precedingIndex + 1, 0, extra);
  }
  return result;
}

function transitionArray(source: unknown[], target: unknown[], current: unknown[]): unknown[] {
  if (!isIdentifiedArray(source) || !isIdentifiedArray(target) || !isIdentifiedArray(current)) {
    return valuesEqual(current, source) ? target : current;
  }

  const sourceById = new Map(source.map(item => [item.id, item]));
  const targetById = new Map(target.map(item => [item.id, item]));
  const currentById = new Map(current.map(item => [item.id, item]));
  const trackedIds = new Set([...sourceById.keys(), ...targetById.keys()]);

  for (const [id, targetItem] of targetById) {
    if (!sourceById.has(id) && !currentById.has(id)) currentById.set(id, targetItem);
    else if (sourceById.has(id) && currentById.has(id)) {
      currentById.set(id, transitionValue(sourceById.get(id), targetItem, currentById.get(id)) as typeof targetItem);
    }
  }

  for (const id of sourceById.keys()) {
    if (targetById.has(id)) continue;
    currentById.delete(id);
  }

  const targetIds = target.map(item => item.id).filter(id => currentById.has(id));
  const uniqueOrder = [...new Set(targetIds)];
  const ordered = uniqueOrder.flatMap(id => {
    const item = currentById.get(id);
    return item ? [item] : [];
  });
  return preserveUntrackedItems(ordered, current, trackedIds) as unknown[];
}

function transitionValue(source: unknown, target: unknown, current: unknown): unknown {
  if (valuesEqual(source, target)) return current;
  if (Array.isArray(source) && Array.isArray(target) && Array.isArray(current)) {
    return transitionArray(source, target, current);
  }
  if (isRecord(source) && isRecord(target) && isRecord(current)) {
    const result = { ...current };
    const keys = new Set([...Object.keys(source), ...Object.keys(target)]);
    for (const key of keys) {
      const sourceHasKey = Object.prototype.hasOwnProperty.call(source, key);
      const targetHasKey = Object.prototype.hasOwnProperty.call(target, key);
      const currentHasKey = Object.prototype.hasOwnProperty.call(current, key);
      if (!sourceHasKey && targetHasKey) {
        if (!currentHasKey) result[key] = target[key];
      } else if (sourceHasKey && !targetHasKey) {
        if (currentHasKey && valuesEqual(current[key], source[key])) delete result[key];
      } else if (sourceHasKey && targetHasKey && currentHasKey) {
        result[key] = transitionValue(source[key], target[key], current[key]);
      } else if (sourceHasKey && targetHasKey && !currentHasKey && !valuesEqual(source[key], target[key])) {
        result[key] = target[key];
      }
    }
    return result;
  }
  return valuesEqual(current, source) ? target : current;
}

/** Replays one user edit while preserving unrelated system-enriched fields. */
export function transitionSequence(source: TestStep[], target: TestStep[], current: TestStep[]): TestStep[] {
  return (transitionArray(source, target, current) as TestStep[])
    .map((step, index) => step.stepNumber === index + 1 ? step : { ...step, stepNumber: index + 1 });
}

export function recordBuildFlowEdit<State>(
  history: BuildFlowHistoryEntry<State>[],
  before: State,
  after: State,
  options: { coalesceKey?: string; timestamp: number },
): BuildFlowHistoryEntry<State>[] {
  if (before === after || valuesEqual(before, after)) return history;
  const next = [...history];
  const previous = next[next.length - 1];
  if (options.coalesceKey && previous?.coalesceKey === options.coalesceKey
      && options.timestamp - previous.timestamp <= BUILD_FLOW_HISTORY_COALESCE_MS
      && valuesEqual(previous.after, before)) {
    next[next.length - 1] = { ...previous, after, timestamp: options.timestamp };
  } else {
    next.push({ before, after, coalesceKey: options.coalesceKey, timestamp: options.timestamp });
  }
  return next.slice(-BUILD_FLOW_HISTORY_LIMIT);
}

