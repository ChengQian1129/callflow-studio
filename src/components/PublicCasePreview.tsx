import { lazy, Suspense, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'sonner';
import { ArrowRight, MessageCircle } from 'lucide-react';
import { loadDirectoryRecording, publicCaseSteps, publicWalkthroughContext, recordedScenarioDraft, resolveCaseMessage, type CaseMessageTarget, type CopyRecordedDraft, type PublicCase, type RecordedDraft, type RecordedScenario } from '../utils/publicCase';
import { preparePreviewSteps } from '../utils/capturedLayers';
import { descriptionFieldOptions } from '../utils/descriptionFields';
import type { MessageStep } from '../types/ie';
import { AuthContext } from '../contexts/authContextBase';
import type { RecordedScenarioSelection } from './RecordedScenarioControls';
import RecordedScenePicker from './RecordedScenePicker';
import WalkthroughPlayer, { walkthroughReadingEntry, type WalkthroughSelection, type WalkthroughReadingEntry } from './WalkthroughPlayer';
import type { PreviewReadingRestore, PreviewReadingView, PreviewReadingViewHandle } from './PreviewMode';
import { canCarryWalkthroughs, readWalkthroughProposal, readWalkthroughs, resolveWalkthrough, type ResolvedWalkthroughTarget, type WalkthroughBinding, type WalkthroughLink } from '../utils/walkthrough';
import type { GuidedRoute, ReadingChat, ReadingChatContext } from '../hooks/useWalkthroughChat';
import BottomWalkthrough from './BottomWalkthrough';
import { loadPreviewMode } from '../utils/workspaceModules';

const PreviewMode = lazy(loadPreviewMode);
const WalkthroughChat = lazy(() => import('./WalkthroughChat'));

export default function PublicCasePreview({ item, messageTarget, walkthroughLink, operationDetailRead = false, scenePickerHost, onCopyRecording, carryWalkthroughsFrom,
  chat, requestedRecording, command, reportChatScope, acknowledgeRecording, onChatRoute }: {
  item: PublicCase;
  messageTarget?: CaseMessageTarget;
  walkthroughLink?: WalkthroughLink;
  operationDetailRead?: boolean;
  scenePickerHost?: HTMLDivElement | null;
  onCopyRecording?: CopyRecordedDraft;
  carryWalkthroughsFrom?: WalkthroughBinding;
  chat?: ReadingChat;
  requestedRecording?: { id: string };
  command?: { route: GuidedRoute; openChat: boolean };
  reportChatScope?: (scope: ReadingChatContext | undefined) => void;
  acknowledgeRecording?: () => void;
  onChatRoute?: (route: GuidedRoute) => void;
}) {
  const auth = useContext(AuthContext);
  const sourceOperationAccess = operationDetailRead && auth?.token
    ? { publicCaseId: item.id, token: auth.token } : undefined;
  const [chosenScenario, setChosenScenario] = useState<{ caseId: string; scenarioId: string; locate?: RecordedScenarioSelection['locateRequest'] }>();
  const [sourceReading, setSourceReading] = useState<{ caseId: string; recordingId?: string; noteId: string;
    revision: number; returnFocusTo: HTMLButtonElement }>();
  const review = item.walkthroughs;
  const guides = useMemo(() => readWalkthroughs(review?.guides) ?? [], [review]);
  const [walkSelection, setWalkSelection] = useState<WalkthroughSelection | undefined>(() =>
    walkthroughLink?.revision === review?.revision && guides.some(guide => guide.id === walkthroughLink?.id
      && guide.steps.some(step => step.id === walkthroughLink?.stepId)) ? walkthroughLink : undefined);
  const [badWalkthroughLink, setBadWalkthroughLink] = useState(Boolean(walkthroughLink && !walkSelection));
  const [guidedRoute, setGuidedRoute] = useState<GuidedRoute>();
  const [chatOpen, setChatOpen] = useState(false);
  const chatTrigger = useRef<HTMLButtonElement>(null);
  const consumedCommand = useRef<typeof command>();
  const [focusedMessageId, setFocusedMessageId] = useState<string>();
  const guideDefinition = guidedRoute?.draft?.id === walkSelection?.id
    ? guidedRoute?.draft : guides.find(guide => guide.id === walkSelection?.id);
  const activeGuide = useMemo(() => {
    if (!guideDefinition || guidedRoute?.guideId !== guideDefinition.id) return guideDefinition;
    const selected = new Set(guidedRoute.stepIds);
    const steps = guideDefinition.steps.filter(step => selected.has(step.id));
    return { ...guideDefinition, steps };
  }, [guideDefinition, guidedRoute]);
  const [inspection, setInspection] = useState<{
    entry: WalkthroughReadingEntry & { keepFocus?: boolean }; target: ResolvedWalkthroughTarget;
  }>();
  const readingRevision = useRef(0);
  const previewView = useRef<PreviewReadingViewHandle>(null);
  const unavailableStepView = useRef<PreviewReadingView | null>(null);
  const [restoreView, setRestoreView] = useState<PreviewReadingRestore>();
  const playerHost = useRef<HTMLDivElement>(null);
  const playerMenu = useRef<HTMLElement>(null);
  const focusStartedWalkthrough = useRef(false);
  useLayoutEffect(() => {
    if (walkSelection && focusStartedWalkthrough.current) {
      focusStartedWalkthrough.current = false;
      playerMenu.current?.focus({ preventScroll: true });
    }
  }, [walkSelection]);
  const scenarioSet = item.recordedScenarios;
  const directory = item.recordingDirectory;
  const linkedInline = useMemo(() => !directory && messageTarget ? resolveCaseMessage(item, messageTarget) : undefined,
    [directory, item, messageTarget]);
  const chosen = chosenScenario?.caseId === item.id
    ? scenarioSet?.items.find(scenario => scenario.id === chosenScenario.scenarioId) : undefined;
  const walkthroughRecording = activeGuide?.recordingId
    ? scenarioSet?.items.find(scenario => scenario.id === activeGuide.recordingId) : undefined;
  const linkedId = directory && messageTarget ? Object.keys(directory.captures)
    .find(id => directory.captures[id] === messageTarget.captureId) : undefined;
  const requestedId = walkthroughRecording?.id ?? chosen?.id ?? linkedId ?? scenarioSet?.defaultId;
  const requestedLocate = chosen && chosenScenario?.locate;
  const [directoryReading, setDirectoryReading] = useState<{ directory: PublicCase['recordingDirectory'];
    recording: RecordedScenario; locate?: RecordedScenarioSelection['locateRequest'] }>();
  const [directoryError, setDirectoryError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const committed = directoryReading?.directory === directory ? directoryReading : undefined;
  useLayoutEffect(() => {
    if (!directory || !requestedId) return;
    setDirectoryError('');
    if (committed?.recording.id === requestedId) {
      if (committed.locate !== requestedLocate) setDirectoryReading({ ...committed, locate: requestedLocate });
      return;
    }
    const controller = new AbortController();
    void loadDirectoryRecording(item, requestedId, controller.signal).then(recording => {
      if (!controller.signal.aborted) setDirectoryReading({ directory, recording, locate: requestedLocate });
    }).catch(() => { if (!controller.signal.aborted) setDirectoryError('Recording could not be loaded.'); });
    return () => controller.abort();
  }, [item, directory, requestedId, requestedLocate, attempt, committed]);
  const activeScenario = directory ? committed?.recording : walkthroughRecording ?? chosen ?? linkedInline?.recording
    ?? scenarioSet?.items.find(scenario => scenario.id === scenarioSet.defaultId);
  const context = useMemo(() => {
    if (!review) return;
    if (!directory) return publicWalkthroughContext(item, review.revision);
    if (activeScenario?.content) return { caseId: item.id, revision: review.revision,
      recordings: [{ id: activeScenario.id, label: activeScenario.label,
        steps: publicCaseSteps({ ...item, content: activeScenario.content }, true) }] };
  }, [item, review, directory, activeScenario]);
  const resolvedPages = useMemo(() => context && activeGuide ? resolveWalkthrough(context, activeGuide) : [], [context, activeGuide]);
  const page = directory && activeScenario?.id !== requestedId ? undefined
    : resolvedPages.find(entry => entry.step.id === walkSelection?.stepId);
  const linkedMessage = useMemo(() => {
    if (!directory) return linkedInline;
    if (!messageTarget || !activeScenario?.content || chosen) return;
    return resolveCaseMessage({ ...item, recordedScenarios: undefined, content: activeScenario.content }, messageTarget);
  }, [directory, linkedInline, item, activeScenario, messageTarget, chosen]);
  const linkedReading = useMemo(() => {
    if (!linkedMessage) return;
    const paths = messageTarget?.fieldId && !directory ? descriptionFieldOptions(linkedMessage.step.capture?.fields ?? [])
      .filter(option => option.path.at(-1) === messageTarget.fieldId) : [];
    return { stepId: linkedMessage.step.id, revision: 0, inspect: true,
      fieldPath: paths.length === 1 ? paths[0].path : undefined,
      fieldId: directory ? messageTarget?.fieldId : undefined };
  }, [linkedMessage, messageTarget?.fieldId, directory]);
  const activeScene = scenarioSet?.scenes?.find(scene => activeScenario && scene.recordingIds.includes(activeScenario.id));
  const copyEnabled = !!onCopyRecording;
  const copyDraft = useMemo(() => auth?.token && copyEnabled && !directory
    ? recordedScenarioDraft(item, activeScenario) : undefined, [auth?.token, copyEnabled, activeScenario, item]);
  const selectedDraft = useRef<RecordedDraft | undefined>(undefined);
  useLayoutEffect(() => {
    selectedDraft.current = copyDraft;
    return () => { selectedDraft.current = undefined; };
  }, [copyDraft]);
  const branchSet = useMemo(() => {
    if (!activeScene || !scenarioSet) return scenarioSet;
    return {
      ...scenarioSet,
      defaultId: activeScene.defaultId,
      items: scenarioSet.items.filter(recording => activeScene.recordingIds.includes(recording.id)),
      comparison: activeScene.comparison,
    };
  }, [activeScene, scenarioSet]);
  const comparison = branchSet?.comparison;
  const choose = (scenarioId: string, currentStepId?: string) => {
    const recording = branchSet?.items.find(candidate => candidate.id === scenarioId);
    if (!recording || scenarioId === activeScenario?.id && (!directory || scenarioId === requestedId)) return;
    stopWalkthrough(false);
    const aligned = activeScenario && comparison?.checkpoints.find(point => point.readings[activeScenario.id].stepId === currentStepId);
    const decision = comparison?.checkpoints.find(point => point.label === activeScene?.decision?.checkpoint);
    const stepId = (aligned ?? decision)?.readings[scenarioId]?.stepId ?? recording.resultStepId;
    setChosenScenario({ caseId: item.id, scenarioId, locate: { stepId, intent: 'branch', usedFallback: !!currentStepId && !aligned } });
  };
  const chooseScene = (sceneId: string) => {
    const scene = scenarioSet?.scenes?.find(candidate => candidate.id === sceneId);
    if (!scene || scene.id === activeScene?.id && (!directory || scene.recordingIds.includes(requestedId ?? ''))) return;
    const recording = scenarioSet?.items.find(candidate => candidate.id === scene.defaultId);
    if (!recording) return;
    stopWalkthrough(false);
    setChosenScenario({ caseId: item.id, scenarioId: scene.defaultId,
      locate: { stepId: recording.resultStepId, intent: 'scene' } });
  };
  const inspect = (scenarioId: string, stepId: string, checkpointLabel?: string) => {
    if (scenarioId !== activeScenario?.id) stopWalkthrough(false);
    setChosenScenario({ caseId: item.id, scenarioId, locate: { stepId, intent: 'inspect', checkpointLabel } });
  };
  const locate = directory ? committed?.locate : requestedLocate;
  const activeContent = activeScenario?.content ?? item.content;
  const activeCase = useMemo(() => ({ ...item, content: activeContent }), [item, activeContent]);
  const [backgroundOverride, setShowBackground] = useState<boolean>();
  const showBackground = backgroundOverride ?? Boolean(linkedMessage?.step.background);
  const nodeLabelSteps = useMemo(() => publicCaseSteps(activeCase, true), [activeCase]);
  const [protocolLayersOverride, setExpandProtocolLayers] = useState<boolean>();
  const baseWalkthroughReading = useMemo(() => {
    if (!page?.focus) return;
    const entry = walkthroughReadingEntry(page.focus, false, 0);
    return 'stepId' in entry ? { ...entry, keepPerspective: true } : entry;
  }, [page]);
  const highlightedMessages = useMemo(() => new Set(page?.focus ? [page.focus, ...page.related]
    .flatMap(target => target && target.kind !== 'note' ? [target.message.id] : []) : []), [page]);
  const walkthroughReading = inspection?.entry ?? baseWalkthroughReading;
  const target = inspection?.target ?? page?.focus;
  const targetMessage = target && target.kind !== 'note' ? target.message : undefined;
  const groupMembers = target?.kind === 'group' ? target.memberIds : undefined;
  const requiresBackground = Boolean(targetMessage && activeContent.steps.some(step =>
    'protocol' in step && (step.id === targetMessage.id || groupMembers?.includes(step.id)) && step.background));
  const baseSteps = useMemo(() => publicCaseSteps(activeCase, showBackground || requiresBackground),
    [activeCase, showBackground, requiresBackground]);
  const foldedSteps = useMemo(() => preparePreviewSteps(baseSteps), [baseSteps]);
  const expandProtocolLayers = protocolLayersOverride ?? Boolean(linkedMessage
    && baseSteps.some(step => step.id === linkedMessage.step.id)
    && !foldedSteps.some(step => step.id === linkedMessage.step.id));
  const expandsFocus = Boolean(targetMessage && (groupMembers ?? [targetMessage.id])
    .some(id => !foldedSteps.some(step => step.id === id)));
  const steps = expandProtocolLayers || expandsFocus ? baseSteps : foldedSteps;
  const origin = useRef<{ view: PreviewReadingView | null; showBackground: boolean; expandProtocolLayers: boolean }>();
  const availableGuides = guides.filter(guide => guide.recordingId === activeScenario?.id && guide.steps.length > 0);
  const liveFocus = activeContent.steps.find(step => 'id' in step && step.id === focusedMessageId);
  const chatMessage = liveFocus && 'capture' in liveFocus ? liveFocus : targetMessage;
  const focusLabel = chatMessage && `Frame ${chatMessage.capture?.frames.join(', ')} · ${chatMessage.messageName}`;
  const readingScope = useMemo(() => review && (!directory || activeScenario) ? {
    caseId: item.id, revision: review.revision, recordingId: activeScenario?.id,
    ...(walkSelection ? { page: { guideId: walkSelection.id, stepId: walkSelection.stepId } } : {}),
    focusedMessageId: chatMessage?.id, focusLabel,
    ...(walkSelection && guidedRoute?.draft ? { draftToken: guidedRoute.draftToken } : {}),
  } : undefined, [item.id, review, directory, activeScenario?.id, walkSelection, chatMessage?.id, focusLabel, guidedRoute]);
  useLayoutEffect(() => { reportChatScope?.(readingScope); }, [readingScope, reportChatScope]);
  useLayoutEffect(() => {
    if (!requestedRecording) return;
    if (requestedRecording.id !== activeScenario?.id && scenarioSet?.items.some(row => row.id === requestedRecording.id)) {
      if (requestedRecording.id !== chosen?.id) {
        stopWalkthrough(false);
        setChosenScenario({ caseId: item.id, scenarioId: requestedRecording.id });
      }
      if (directory) return;
    }
    acknowledgeRecording?.();
  }, [requestedRecording, activeScenario?.id, chosen?.id, directory]);
  useLayoutEffect(() => {
    if (!command || command === consumedCommand.current || !context) return;
    const { route } = command;
    const recordingId = route.draft?.recordingId ?? guides.find(guide => guide.id === route.guideId)?.recordingId;
    if (recordingId !== activeScenario?.id && recordingId === requestedRecording?.id) return;
    const guide = route.draft ? readWalkthroughProposal(context, {
      binding: { caseId: context.caseId, revision: context.revision, recordingId: route.draft.recordingId },
      walkthrough: route.draft,
    }) : guides.find(guide => guide.id === route.guideId);
    consumedCommand.current = command;
    if (!guide || guide.id !== route.guideId || guide.recordingId !== activeScenario?.id
      || !Array.isArray(route.stepIds) || !route.stepIds.includes(route.activeStepId)
      || route.stepIds.some(id => !guide.steps.some(step => step.id === id))) return;
    const resolved = resolveWalkthrough(context, guide).find(entry => entry.step.id === route.activeStepId);
    if (!resolved?.focus) return;
    if (!walkSelection) origin.current = { view: previewView.current?.capture() ?? null, showBackground, expandProtocolLayers };
    unavailableStepView.current = null;
    setGuidedRoute(previous => !command.openChat && previous?.guideId === route.guideId
      ? { ...route, stepIds: [...new Set([...previous.stepIds, ...route.stepIds])] }
      : route);
    setWalkSelection({ id: guide.id, stepId: route.activeStepId });
    setFocusedMessageId(undefined);
    const field = route.inspectField && [resolved.focus, ...resolved.related].find(target => target?.kind === 'field');
    setInspection(field ? { entry: walkthroughReadingEntry(field, true, ++readingRevision.current), target: field } : undefined);
    if (command.openChat) setChatOpen(true);
  }, [command, context, guides, activeScenario?.id, requestedRecording?.id]);
  const startWalkthrough = (guideId: string) => {
    const guide = availableGuides.find(candidate => candidate.id === guideId);
    if (!guide) return;
    origin.current = { view: previewView.current?.capture() ?? null, showBackground, expandProtocolLayers };
    setBadWalkthroughLink(false);
    setGuidedRoute(undefined);
    setInspection(undefined);
    focusStartedWalkthrough.current = true;
    setWalkSelection({ id: guide.id, stepId: guide.steps[0].id });
  };
  function stopWalkthrough(restore: boolean) {
    if (!walkSelection) return;
    const previous = origin.current;
    origin.current = undefined;
    unavailableStepView.current = null;
    setWalkSelection(undefined);
    setGuidedRoute(undefined);
    setInspection(undefined);
    if (previous) {
      setShowBackground(previous.showBackground);
      setExpandProtocolLayers(previous.expandProtocolLayers);
      if (restore && previous.view) setRestoreView({ view: previous.view,
        getFocus: () => playerHost.current?.querySelector<HTMLElement>('[data-walkthrough-launch]') ?? null });
    }
    if (restore && walkthroughRecording && (directory || !previous)) {
      setChosenScenario({ caseId: item.id, scenarioId: walkthroughRecording.id });
    }
    const url = new URL(window.location.href);
    if (url.searchParams.has('walkthrough')) {
      for (const key of ['walkthrough', 'walkthroughStep', 'walkthroughRevision']) url.searchParams.delete(key);
      window.history.replaceState(window.history.state, '', url);
    }
  }
  const backgroundCount = activeContent.steps.filter(step => 'protocol' in step && step.background).length;
  const hasFoldableLayers = useMemo(() => !!scenarioSet && preparePreviewSteps(nodeLabelSteps).length < nodeLabelSteps.length,
    [scenarioSet, nodeLabelSteps]);
  const displayOptions = [
    ...(backgroundCount ? [{ id: 'background', label: `Background messages · ${backgroundCount}`,
      checked: showBackground || requiresBackground, onChange: setShowBackground }] : []),
    ...(!scenarioSet || hasFoldableLayers ? [{ id: 'protocol-layers', label: 'Expand same-frame protocol layers',
      checked: expandProtocolLayers || expandsFocus, onChange: setExpandProtocolLayers }] : []),
  ];
  const copyWalkthroughLink = async () => {
    if (!activeGuide || !page || !review) return;
    const url = new URL(window.location.pathname, window.location.origin);
    url.search = new URLSearchParams({ workspace: 'explore', view: 'preview', case: item.id,
      walkthrough: activeGuide.id, walkthroughStep: page.step.id, walkthroughRevision: review.revision }).toString();
    try {
      await navigator.clipboard.writeText(url.href);
      toast.success('Walkthrough step link copied');
    } catch {
      toast.error('Could not copy the walkthrough step link');
    }
  };
  const copyMessageLink = async (step: MessageStep) => {
    const linkCase = directory ? { ...activeCase, recordedScenarios: undefined } : item;
    if (!step.capture?.captureId || !resolveCaseMessage(linkCase, { captureId: step.capture.captureId, stepId: step.id })) {
      toast.error('Recorded message unavailable');
      return;
    }
    const url = new URL(window.location.pathname, window.location.origin);
    url.search = new URLSearchParams({ workspace: 'explore', view: 'preview', case: item.id,
      recording: step.capture.captureId, message: step.id }).toString();
    try {
      await navigator.clipboard.writeText(url.href);
      toast.success('Message link copied');
    } catch {
      toast.error('Could not copy the message link');
    }
  };
  const copyScope = useRef<{ item: PublicCase; requestedId?: string }>();
  useLayoutEffect(() => {
    copyScope.current = { item, requestedId };
    return () => { copyScope.current = undefined; };
  }, [item, requestedId]);
  const copyDirectoryRecording = async (recordingId: string, carryOutlines = false) => {
    if (!onCopyRecording) return;
    const isSelected = () => copyScope.current?.item === item && copyScope.current.requestedId === recordingId;
    try {
      const recording = await loadDirectoryRecording(item, recordingId, undefined, true);
      const draft = recordedScenarioDraft(item, recording);
      if (draft && isSelected()) await onCopyRecording(draft, isSelected, carryOutlines);
    } catch {
      if (isSelected()) toast.error('Recording could not be copied');
    }
  };
  const scenePicker = scenarioSet && activeScene && <RecordedScenePicker key={item.id} set={scenarioSet} active={activeScene}
    activeRecordingId={activeScenario?.id} onChoose={chooseScene} onInspect={inspect} onReadSource={(noteId, returnFocusTo) =>
      setSourceReading(previous => ({ caseId: item.id, recordingId: activeScenario?.id, noteId,
        returnFocusTo, revision: (previous?.revision ?? 0) + 1 }))} />;
  const inspectTarget = (target: ResolvedWalkthroughTarget) => {
    if (!page?.focus && !inspection) unavailableStepView.current = previewView.current?.capture() ?? null;
    setInspection({ entry: walkthroughReadingEntry(target, true, ++readingRevision.current), target });
  };
  const selectWalkthroughStep = (stepId: string) => {
    if (!activeGuide) return;
    unavailableStepView.current = null;
    setFocusedMessageId(undefined);
    setInspection(undefined);
    setWalkSelection({ id: activeGuide.id, stepId });
  };
  const returnToStep = page?.focus || inspection ? () => {
    const target = page?.focus;
    if (!target) {
      const previous = unavailableStepView.current;
      unavailableStepView.current = null;
      setInspection(undefined);
      if (previous) setRestoreView({ view: previous, getFocus: () => playerMenu.current });
      return;
    }
    setInspection({ entry: { ...walkthroughReadingEntry(target, false, ++readingRevision.current), keepFocus: true }, target });
  } : undefined;
  const hasChat = Boolean(chat && readingScope && (!scenarioSet || activeScenario));
  const directoryCopy = directory && auth?.token && onCopyRecording && activeScenario?.id === requestedId ? requestedId : undefined;
  const carryDirectoryOutlines = directoryCopy && review && canCarryWalkthroughs(carryWalkthroughsFrom,
    { caseId: item.id, revision: review.revision, recordingId: directoryCopy });
  return <div data-walkthrough-preview className={`flex h-full w-full min-h-0 min-w-0 flex-col${activeScene ? ' mx-auto max-w-[120rem]' : ''}`}>
    {scenePickerHost ? createPortal(scenePicker, scenePickerHost) : scenePickerHost === undefined && scenePicker &&
      <div className="shrink-0 border-b border-slate-200 bg-white px-3 py-0.5">{scenePicker}</div>}
    {messageTarget && !linkedMessage && !chosen && (!directory || !linkedId || activeScenario?.id === linkedId)
      && <p role="status" className="shrink-0 border-b border-slate-200 px-3 py-1 text-xs text-slate-600">Linked message unavailable</p>}
    {directory && requestedId !== activeScenario?.id && <p role={directoryError ? 'alert' : 'status'} className="shrink-0 border-b border-slate-200 px-3 py-1 text-xs text-slate-600">
      {directoryError || 'Loading recording…'} {directoryError && <button type="button" className="text-blue-700 underline" onClick={() => setAttempt(value => value + 1)}>Retry</button>}
    </p>}
    {badWalkthroughLink && <p role="status" className="shrink-0 border-b border-slate-200 px-3 py-1 text-xs text-slate-600">Linked walkthrough step unavailable</p>}
    {!walkSelection && (!directory || activeScenario?.id === requestedId) && availableGuides.length > 0 && <div ref={playerHost} className="shrink-0">
      {availableGuides.length === 1 ? <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-slate-200 bg-slate-50 px-3 py-2 sm:px-4">
        <div className="min-w-0">
          <p className="text-xs font-medium text-blue-800">Walkthrough · {availableGuides[0].steps.length} steps</p>
          <p className="break-words text-sm font-semibold text-slate-900">{availableGuides[0].title}</p>
        </div>
        <button type="button" data-walkthrough-launch onClick={() => startWalkthrough(availableGuides[0].id)}
          className="inline-flex min-h-9 items-center gap-2 rounded border border-blue-200 bg-white px-2.5 text-xs font-semibold text-blue-800 hover:bg-blue-50 focus-visible:outline-blue-600">
          Start walkthrough <ArrowRight size={15} aria-hidden="true" />
        </button>
      </div> : <WalkthroughPlayer guides={availableGuides} onStart={startWalkthrough} onStep={() => {}}
        onClose={() => {}} onInspect={() => {}} />}
    </div>}
    {(!directory || activeScenario) && <div className="min-h-0 min-w-0 flex-1" data-loaded-recording={activeScenario?.id}>
      <Suspense fallback={<p className="p-4 text-xs">Loading flow preview…</p>}>
        <PreviewMode steps={steps} nodeLabelSteps={nodeLabelSteps} declaredNodes={activeContent.nodes}
          readingEntry={walkSelection ? walkthroughReading : sourceReading?.caseId === item.id && sourceReading.recordingId === activeScenario?.id ? sourceReading : !chosen ? linkedReading : undefined}
          readingViewRef={previewView} restoreReadingView={restoreView} walkthroughHighlightIds={highlightedMessages}
          onSelectSourceStep={hasChat ? setFocusedMessageId : undefined}
          initialSelectedStepId={locate?.stepId ?? (!chosen ? linkedReading?.stepId : undefined) ?? activeScenario?.resultStepId}
          recordedScenario={branchSet && activeScenario ? { set: branchSet, active: activeScenario, scene: activeScene,
            onChange: choose, onInspect: inspect, locateRequest: locate } : undefined}
          displayOptions={displayOptions} useInstanceLanes={false} compactRecordedDetails publicCaseId={item.id} sourceOperationAccess={sourceOperationAccess}
          startWithDetailsCollapsed={Boolean(directory && !review)}
          onCopyMessageLink={copyMessageLink}
          onCopyWalkthroughOutlines={carryDirectoryOutlines ? () => void copyDirectoryRecording(directoryCopy, true)
            : copyDraft && onCopyRecording && canCarryWalkthroughs(carryWalkthroughsFrom, copyDraft.walkthroughSource)
            ? () => void onCopyRecording(copyDraft, () => selectedDraft.current === copyDraft, true) : undefined}
          onCopyRecording={directoryCopy ? () => void copyDirectoryRecording(directoryCopy)
            : copyDraft && onCopyRecording ? () => void onCopyRecording(copyDraft, () => selectedDraft.current === copyDraft) : undefined} />
      </Suspense>
    </div>}
    {chat && hasChat && <div className="relative z-[46] min-w-0 shrink-0 border-t border-slate-200 bg-white">
      <button type="button" ref={chatTrigger} aria-expanded={chatOpen} aria-controls="preview-case-conversation"
        data-preview-ask-ai
        onClick={() => setChatOpen(open => !open)}
        className="flex min-h-8 items-center gap-1.5 px-3 text-xs font-semibold text-blue-800 hover:bg-blue-50">
        <MessageCircle size={15} aria-hidden="true" />{chatOpen ? 'Hide conversation' : 'Ask AI'}
        {!chatOpen && chat.pending && <span role="status" className="font-normal text-slate-600">Reading the recording…</span>}
      </button>
      {chatOpen && <div id="preview-case-conversation"
        className="h-[min(35dvh,17rem)] max-w-3xl border-t border-slate-200 sm:border-r">
        <Suspense fallback={<p role="status" className="p-3 text-xs text-slate-600">Loading conversation…</p>}>
          <WalkthroughChat chat={chat} recordingLabel={activeScenario?.label} inPreview
            onClose={() => { setChatOpen(false); chatTrigger.current?.focus(); }}
            onRoute={route => { setChatOpen(false); onChatRoute?.(route); }} />
        </Suspense>
      </div>}
    </div>}
    <BottomWalkthrough guide={activeGuide} page={page} menuRef={playerMenu}
      inspecting={Boolean(inspection && ('inspect' in inspection.entry ? inspection.entry.inspect : true))}
      onStep={selectWalkthroughStep}
      onReturn={returnToStep} onClose={() => stopWalkthrough(true)}
      onShare={guidedRoute?.draft ? undefined : copyWalkthroughLink} draft={Boolean(guidedRoute?.draft)} onInspect={inspectTarget} />
  </div>;
}
