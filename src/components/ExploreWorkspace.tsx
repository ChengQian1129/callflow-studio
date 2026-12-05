import { type ComponentProps } from 'react';
import type MainContent from './MainContent';
import AatCasesMode from './AatCasesMode';
import PublicCaseObservation from './PublicCaseObservation';
import type { LabRun } from '../utils/labProcedure';
import type { CopyRecordedDraft } from '../utils/publicCase';
import type { WalkthroughBinding } from '../utils/walkthrough';

type ContextProps = Pick<ComponentProps<typeof MainContent>, 'viewMode' | 'onModeChange' | 'persistQueueHandle' | 'onQueueSyncedChange'>;


export default function ExploreWorkspace({ recordedRun, sourceRead = false, operationDetailRead = false, onCopyRecording, carryWalkthroughsFrom, ...context }: ContextProps & { recordedRun: LabRun | null; sourceRead?: boolean; operationDetailRead?: boolean; onCopyRecording?: CopyRecordedDraft; carryWalkthroughsFrom?: WalkthroughBinding }) {
  return <AatCasesMode sourceRead={sourceRead} sharedCaseMode operationDetailRead={operationDetailRead} sourceNameSearch={sourceRead} activeSection={context.viewMode}
    defaultCase={recordedRun ? { id: recordedRun.id, name: recordedRun.title,
      content: <PublicCaseObservation {...context} run={recordedRun} /> } : undefined}
    renderCase={selection => <PublicCaseObservation key={selection.sourceObjectId} {...context} selection={selection}
      onCopyRecording={onCopyRecording} carryWalkthroughsFrom={carryWalkthroughsFrom} />} />;
}
