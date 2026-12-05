import { useEffect, useState } from 'react';
import { useAuth } from '../contexts/useAuth';
import AuthModal from './Auth/AuthModal';
import { isSourceCase, type SourceCase } from '../utils/sourceCase';
import { desktopEnvironment } from '../utils/desktopEnvironment';
import SourceCaseOverview from './SourceCaseOverview';

type PublicCase = { id: string; title: string };
type PublicDetail = PublicCase & { content: { description?: string; steps: Array<{
  from: string; to: string; message: string; description: string;
}> } };

/** Public content contains no source aliases, arbitrary HTML or private links. */
export default function PublicCasesWorkspace({ embedded = false }: { embedded?: boolean }) {
  const { user, logout } = useAuth();
  const showAccountControls = !desktopEnvironment()?.singleUser;
  const [loginOpen, setLoginOpen] = useState(false);
  const [cases, setCases] = useState<PublicCase[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<PublicDetail | SourceCase | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/public/cases', { signal: controller.signal, cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error();
        const payload = await response.json();
        if (!controller.signal.aborted) setCases(Array.isArray(payload.cases) ? payload.cases : []);
      }).catch(() => { if (!controller.signal.aborted) setError(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    setDetail(null);
    if (!selectedId) return;
    const controller = new AbortController();
    void fetch('/api/public/cases/' + encodeURIComponent(selectedId), { signal: controller.signal, cache: 'no-store' })
      .then(async response => { if (!response.ok) throw new Error(); return response.json(); })
      .then(value => {
        if (value?.kind === 'source_case' && !isSourceCase(value)) throw new Error();
        if (!controller.signal.aborted) setDetail(value);
      })
      .catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [selectedId]);
  return <div className={embedded ? 'min-h-0 flex-1 overflow-auto bg-slate-50 text-slate-700' : 'min-h-screen bg-slate-50 text-slate-700'}>
    {!embedded && <header className="flex items-center justify-between border-b border-gray-200 bg-white px-4 py-3">
      <span className="text-sm font-semibold">Cases</span>
      {showAccountControls && (user ? <button className="text-xs text-blue-700" onClick={logout}>Sign out</button>
        : <button className="text-xs text-blue-700" onClick={() => setLoginOpen(true)}>Sign in</button>)}
    </header>}
    <main className="mx-auto max-w-5xl break-words p-4 [overflow-wrap:anywhere]">
      {loading && <p role="status" className="text-sm">Loading cases…</p>}
      {error && <p role="alert" className="text-sm">Cases are unavailable.</p>}
      {!loading && !error && !cases.length && <p className="text-sm">No published cases available.</p>}
      <nav aria-label="Published cases" className="flex flex-wrap gap-2">{cases.map(item =>
        <button key={item.id} aria-pressed={selectedId === item.id} onClick={() => { setError(false); setSelectedId(item.id); }}
          className="rounded border border-gray-200 bg-white px-3 py-2 text-left text-xs hover:bg-blue-50">{item.title}</button>)}</nav>
      {detail && isSourceCase(detail) ? <SourceCaseOverview key={detail.id} item={detail} /> : detail && 'content' in detail && <article className="mt-5">
        <h1 className="text-base font-semibold">{detail.title}</h1>
        {detail.content.description && <p className="mt-2 whitespace-pre-wrap text-sm">{detail.content.description}</p>}
        <ol className="mt-4 divide-y divide-gray-200">{detail.content.steps.map((step, index) =>
          <li key={index} className="py-3 text-sm"><p>{index + 1}. {step.from} → {step.to}: <strong>{step.message}</strong></p>
            {step.description && <p className="mt-1 whitespace-pre-wrap text-xs">{step.description}</p>}</li>)}</ol>
      </article>}
    </main>
    {showAccountControls && <AuthModal isOpen={loginOpen} onClose={() => setLoginOpen(false)} />}
  </div>;
}
