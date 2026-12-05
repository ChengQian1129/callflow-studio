import { useEffect, useMemo, useState } from 'react';
import type { MessageStep, TestStep } from '../types/ie';
import { loadMessageDetail, loadMessageLibraryIndex } from '../utils/dataLoader';
import { findMessageLibraryReference } from '../utils/messageLibraryReference';
import { expandCapturedIeListForPreview, mergeCapturedIeTreeWithTruth } from '../utils/capturedIeTruth';

/** Attach definitions to the AI context without changing packet identity or values. */
export function useAITruthContext(sequence: TestStep[], selected: MessageStep | null) {
  const [index, setIndex] = useState<MessageStep[]>([]);
  const [indexError, setIndexError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [detail, setDetail] = useState<MessageStep | null>(null);
  const [detailError, setDetailError] = useState(false);
  useEffect(() => {
    let active = true;
    setIndexError(false);
    void loadMessageLibraryIndex().then(value => { if (active) setIndex(value); })
      .catch(() => { if (active) setIndexError(true); });
    return () => { active = false; };
  }, [attempt]);
  const references = useMemo(() => new Map(sequence.filter((step): step is MessageStep => step.type === 'message')
    .map(step => {
      const identity = step.truthContext ? { ...step, ...step.truthContext } : step;
      // Use the same carrier-aware matcher as Preview/CaptureParameters. A
      // folded NGAP/S1AP observation may carry a NAS name in messageName while
      // its library identity is the physical carrier.
      return [step.id, findMessageLibraryReference(identity, index)];
    })), [sequence, index]);
  const reference = selected ? references.get(selected.id) : null;
  const referenceId = reference?.id;
  useEffect(() => {
    let active = true;
    setDetail(null);
    setDetailError(false);
    if (referenceId) void loadMessageDetail(referenceId).then(value => { if (active) setDetail(value); })
      .catch(() => { if (active) setDetailError(true); });
    return () => { active = false; };
  }, [referenceId, attempt]);
  const enrich = (step: MessageStep, definition?: MessageStep | null): MessageStep => definition ? {
    ...step, librarySource: definition.librarySource, docStatus: definition.docStatus,
    primary_ref: definition.primary_ref, truthReferenceId: definition.id,
  } : step;
  const activeSequence = useMemo(() => sequence.map(step => step.type === 'message'
    ? enrich(step, references.get(step.id)) : step), [sequence, references]);
  const definition = detail?.id === referenceId ? detail : null;
  const selectedStep = selected ? enrich({
    ...selected,
    // Authored occurrences own their IE values, including empty lists and removals.
    // Library definitions enrich references; they never replace draft values.
    ...(selected.capture ? { capture: { ...selected.capture, fields: expandCapturedIeListForPreview(mergeCapturedIeTreeWithTruth(
      selected.capture.fields, definition ? [...definition.mandatoryIEs, ...definition.optionalIEs] : [],
    )) } } : {}),
  }, definition || reference) : null;
  return { activeSequence, selectedStep, error: indexError || detailError, retry: () => setAttempt(value => value + 1),
    loading: Boolean(referenceId && !definition && !detailError) };
}
