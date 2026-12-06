import { lazy, Suspense, useEffect, useState } from 'react';
import { ArrowLeft, LogIn } from 'lucide-react';
import { useAuth } from '../contexts/useAuth';
import type { MessageStep } from '../types/ie';
import { captureImportJson } from '../utils/captureImport';
import { loadPreviewMode } from '../utils/workspaceModules';
import AuthModal from './Auth/AuthModal';

const PreviewMode = lazy(loadPreviewMode);
type FocusedCapture = { title: string; steps: MessageStep[]; focusId: string; fieldPath?: string[] };
type Result = { reference: string; token: string; preview?: FocusedCapture; error?: string };

export default function CapturePreviewLink({ reference }: { reference: string }) {
  const { token } = useAuth();
  const [signIn, setSignIn] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const current = result?.reference === reference && result.token === token ? result : null;

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    const showError = (error: string) => {
      if (!controller.signal.aborted) setResult({ reference, token, error });
    };
    try {
      if (!reference || reference.length > 2048) throw new Error('Invalid Preview link.');
      const focus: unknown = JSON.parse(reference);
      if (!focus || typeof focus !== 'object' || Array.isArray(focus)) throw new Error('Invalid Preview link.');
      void captureImportJson<FocusedCapture>('/api/capture-imports/preview-link', token, {
        method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(focus),
      }).then(preview => {
        if (!controller.signal.aborted) setResult({ reference, token, preview });
      }).catch(error => showError(error.message));
    } catch {
      showError('Invalid Preview link.');
    }
    return () => controller.abort();
  }, [reference, token]);

  return <main className="flex h-dvh min-w-0 flex-col overflow-hidden bg-slate-50 text-slate-700">
    <header className="flex shrink-0 items-center gap-3 border-b border-slate-200 bg-white px-3 py-2 sm:px-4">
      <a href="/?workspace=studio&view=build"
        className="inline-flex shrink-0 items-center gap-1.5 rounded px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 focus-visible:ring-2 focus-visible:ring-blue-500">
        <ArrowLeft size={15} aria-hidden="true" />Studio
      </a>
      <h1 className="min-w-0 truncate text-sm font-semibold" title={current?.preview?.title}>
        {current?.preview?.title || 'Capture Preview'}
      </h1>
    </header>
    {!token ? <div className="p-4">
      <button type="button" onClick={() => setSignIn(true)}
        className="inline-flex items-center gap-1.5 rounded border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium hover:bg-slate-100 focus-visible:ring-2 focus-visible:ring-blue-500">
        <LogIn size={15} aria-hidden="true" />Sign in to open Preview
      </button>
      <AuthModal isOpen={signIn} onClose={() => setSignIn(false)} />
    </div> : current?.error ? <p role="alert" className="p-4 text-sm text-red-800">{current.error}</p>
      : <div className="relative min-h-0 flex-1">
        {current?.preview ? <Suspense fallback={<p role="status" className="p-4 text-sm">Loading Preview…</p>}>
          <PreviewMode key={reference} steps={current.preview.steps} initialSelectedStepId={current.preview.focusId}
            readingEntry={current.preview.fieldPath ? { stepId: current.preview.focusId, revision: 0,
              inspect: true, fieldPath: current.preview.fieldPath } : undefined}
            useInstanceLanes={false} compactRecordedDetails showObservedAddresses />
        </Suspense> : <p role="status" className="p-4 text-sm">Loading Preview…</p>}
      </div>}
  </main>;
}
