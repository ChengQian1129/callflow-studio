import { lazy, useContext, useMemo, useState, type ComponentProps } from 'react';
import MainContent from './MainContent';
import type { CaseSelection } from './AatCasesMode';
import { publicCaseSteps, resolveCaseMessage, type CopyRecordedDraft } from '../utils/publicCase';
import { AuthContext } from '../contexts/authContextBase';
import { useWalkthroughChat, type GuidedRoute, type ReadingChatContext } from '../hooks/useWalkthroughChat';
import { readWalkthroughs, type WalkthroughBinding } from '../utils/walkthrough';
import PublicCasePreview from './PublicCasePreview';
import SourceCaseOverview from './SourceCaseOverview';
import type { LabRun } from '../utils/labProcedure';

const WalkthroughChat = lazy(() => import('./WalkthroughChat'));

type ContextProps = Pick<ComponentProps<typeof MainContent>, 'viewMode' | 'onModeChange' | 'persistQueueHandle' | 'onQueueSyncedChange'>;
const readOnly = () => {};

export default function PublicCaseObservation({ selection, run, onCopyRecording, carryWalkthroughsFrom, ...context }: ContextProps & { selection?: CaseSelection; run?: LabRun; onCopyRecording?: CopyRecordedDraft; carryWalkthroughsFrom?: WalkthroughBinding }) {
  const item = selection?.publicCase;
  const auth = useContext(AuthContext);
  const [scope, setScope] = useState<ReadingChatContext>();
  const [requestedRecording, setRequestedRecording] = useState<{ id: string }>();
  const [command, setCommand] = useState<{ route: GuidedRoute; openChat: boolean }>();
  const review = item?.walkthroughs;
  const guides = useMemo(() => readWalkthroughs(review?.guides) ?? [], [review]);
  const recordings = item?.recordedScenarios?.items;
  const linkedRecording = item && selection?.messageTarget && resolveCaseMessage(item, selection.messageTarget)?.recording?.id;
  const defaultRecording = guides.find(guide => guide.id === selection?.walkthroughLink?.id)?.recordingId
    ?? linkedRecording ?? item?.recordedScenarios?.defaultId;
  const recordingId = requestedRecording?.id ?? scope?.recordingId ?? defaultRecording;
  const canAsk = recordings ? recordings.some(row => row.id === recordingId)
    : guides.some(guide => guide.recordingId === undefined);
  const hasConversation = Boolean(review && (recordings?.length || guides.length));
  const boundScope = item && review && canAsk
    ? scope?.caseId === item.id && scope.revision === review.revision && scope.recordingId === recordingId ? scope
      : { caseId: item.id, revision: review.revision, recordingId }
    : undefined;
  const chat = useWalkthroughChat(auth?.token, boundScope);
  const recordingLabel = recordings?.find(row => row.id === recordingId)?.label;
  const follow = (route: GuidedRoute, openChat = false) => {
    setCommand({ route, openChat });
    if (openChat) context.onModeChange?.('preview');
  };
  const steps = useMemo(() => run?.steps || (item ? publicCaseSteps(item) : []), [item, run]);
  if (selection?.traceLoading) return <p role="status" className="p-4 text-xs">Loading case…</p>;
  if (selection?.traceError) return <p role="alert" className="p-4 text-xs text-red-700">{selection.traceError}</p>;
  if (selection?.sourceCase) return <SourceCaseOverview key={selection.sourceCase.id} item={selection.sourceCase} />;
  if (!item && !run) return null;
  return <MainContent {...context} observationMode isPresentationDemo sequence={steps} setSequence={readOnly}
    useInstanceLanes={false} setUseInstanceLanes={readOnly} instanceRoleMap={null} setInstanceRoleMap={readOnly}
    caseName={item?.title || run!.title} setCaseName={readOnly}
    caseDescription={item?.content.description || ''} setCaseDescription={readOnly}
    observationChat={hasConversation ? <WalkthroughChat chat={chat} recordings={recordings} recordingLabel={recordingLabel}
      onRecordingChange={id => { setRequestedRecording({ id }); setScope(undefined); setCommand(undefined); }}
      onRoute={route => follow(route, true)} /> : undefined}
    previewContent={item ? <PublicCasePreview key={JSON.stringify([selection?.messageTarget, selection?.walkthroughLink])} item={item}
      messageTarget={selection?.messageTarget} walkthroughLink={selection?.walkthroughLink}
      operationDetailRead={selection?.operationDetailRead} scenePickerHost={selection?.scenePickerHost} onCopyRecording={onCopyRecording}
      carryWalkthroughsFrom={carryWalkthroughsFrom}
      chat={hasConversation ? chat : undefined} requestedRecording={requestedRecording} command={command}
      reportChatScope={setScope} acknowledgeRecording={() => setRequestedRecording(undefined)}
      onChatRoute={route => follow(route)} /> : undefined}
    conversationId={`public-observation-${item?.id || run!.id}`} />;
}

