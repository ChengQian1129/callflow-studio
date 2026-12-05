import { lazy, memo, Suspense, useContext } from 'react';
import { AuthContext } from '../contexts/authContextBase';
import { useCapturedDecode } from '../hooks/useCapturedDecode';
import type { CaptureParametersProps } from './CaptureParameters';

const CaptureParametersView = lazy(async () => ({ default: (await import('./CaptureParameters')).CaptureParametersView }));

export default memo(function PreviewCaptureParameters(props: CaptureParametersProps) {
  const token = useContext(AuthContext)?.token ?? null;
  const decode = useCapturedDecode(props.step.capture, token);
  return <Suspense fallback={<p role="status" className="text-xs text-slate-600">Loading details…</p>}>
    <CaptureParametersView {...props} decode={decode} />
  </Suspense>;
});
