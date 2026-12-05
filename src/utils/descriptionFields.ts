import type { IENode, MessageStep } from '../types/ie';
import { capturedMessageFields } from './capturedMessageFields';
import { isPrivateCaptureUrl } from './captureImport';

export function messageDescriptionFields(step: MessageStep, fields = step.capture?.fields ?? []): IENode[] {
  return capturedMessageFields(fields, step.capture?.readingFieldIds);
}

export function lazyDescriptionDetailUrl(step: MessageStep): string | undefined {
  const capture = step.capture;
  if (!capture?.assetId || capture.fields.length || capture.messageIds.length !== 1 || !capture.readingFieldIds?.length) return;
  const url = capture.detailUrl;
  if (url && url === `/api/capture-imports/${capture.assetId}/messages/${capture.messageIds[0]}` && isPrivateCaptureUrl(url)) return url;
}

/** A private lazy detail can be opened by its scoped root before its children are fetched. */
export function canOpenDescriptionField(step: MessageStep, path: readonly string[]) {
  if (!path?.length) return false;
  const capture = step.capture;
  if (lazyDescriptionDetailUrl(step)) {
    return capture?.readingFieldIds?.filter(id => id === path[0]).length === 1;
  }
  return Boolean(resolveDescriptionField(messageDescriptionFields(step), path));
}

export function resolveDescriptionField(fields: readonly IENode[], path: readonly string[]): IENode | undefined {
  let siblings = fields;
  let field: IENode | undefined;
  for (const id of path) {
    const matches = siblings.filter(node => node.id === id);
    if (!id || matches.length !== 1) return;
    [field] = matches;
    siblings = field.type === 'container' ? field.children : [];
  }
  return field;
}

function pathsForId(fields: readonly IENode[], id: string, prefix: string[] = []): string[][] {
  return fields.flatMap(node => {
    const path = [...prefix, node.id];
    return [...(node.id === id ? [path] : []), ...(node.type === 'container' ? pathsForId(node.children, id, path) : [])];
  });
}

export function renderedDescriptionFieldPath(source: readonly IENode[], rendered: readonly IENode[], path: string[]): string[] | undefined {
  const field = resolveDescriptionField(source, path);
  if (!field) return;
  if (resolveDescriptionField(rendered, path)?.type === field.type) return path;
  if (pathsForId(source, field.id).length !== 1) return;
  const matches = pathsForId(rendered, field.id);
  if (matches.length === 1 && resolveDescriptionField(rendered, matches[0])?.type === field.type) return matches[0];
}

export function descriptionFieldOptions(fields: readonly IENode[], parents: string[] = [], labels: string[] = []): { path: string[]; label: string }[] {
  return fields.flatMap(node => {
    if (!node.id || fields.filter(sibling => sibling.id === node.id).length !== 1) return [];
    const path = [...parents, node.id];
    const names = [...labels, node.label];
    return [{ path, label: names.join(' › ') },
      ...(node.type === 'container' ? descriptionFieldOptions(node.children, path, names) : [])];
  });
}
