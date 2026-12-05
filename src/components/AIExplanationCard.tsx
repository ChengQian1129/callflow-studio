import ReactMarkdown from 'react-markdown';
import clsx from 'clsx';
import { BookOpen, ArrowUpRight } from 'lucide-react';
import type { AIExplanation, AIExplainTarget } from '../types/ai';
import { REMARK_PLUGINS, buildSpecViewerUrl, linkifySpec } from '../utils/markdown';

interface AIExplanationCardProps {
  explanation: AIExplanation;
  onJumpToTarget?: (target: AIExplainTarget) => void;
  variant?: 'default' | 'compact';
}

const formatTargetLabel = (target?: AIExplainTarget) => {
  if (!target) return 'Unknown focus';
  if (target.kind === 'ie_field') {
    const path = target.ie_path?.length ? target.ie_path.join(' › ') : target.ie_name;
    return path ? `IE · ${path}` : 'IE field';
  }
  if (target.kind === 'ie_trace') {
    return target.ie_name ? `Trace · ${target.ie_name}` : 'Trace';
  }
  const message = target.message_id || (typeof target.index_in_flow === 'number' ? `Step ${target.index_in_flow + 1}` : null);
  return message ? `Step · ${message}` : 'Step';
};

const renderSpecLink = (ref: { name: string; section?: string; url?: string }) => {
  if (!ref.name) return null;
  const { name, section, url } = ref;
  const href = url || buildSpecViewerUrl({ ts: name, section });
  const label = section ? `${name} §${section}` : name;
  return (
    <a
      key={`${name}-${section ?? 'root'}`}
      href={href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 rounded-full border border-slate-200 px-2 py-0.5 text-[11px] text-slate-600 transition-colors hover:border-slate-400 hover:text-slate-900"
    >
      <BookOpen className="h-3 w-3" />
      {label}
    </a>
  );
};

export default function AIExplanationCard({ explanation, onJumpToTarget, variant = 'default' }: AIExplanationCardProps) {
  const { target, summary, details_md, spec_refs = [], what_if = [] } = explanation;
  const cardClasses = clsx(
    'rounded-2xl border border-slate-200 bg-white p-4 shadow-sm',
    variant === 'compact' ? 'text-xs' : 'text-sm',
  );
  const targetLabel = formatTargetLabel(target);

  return (
    <div className={cardClasses}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{targetLabel}</p>
          {summary && <h4 className="mt-1 text-base font-semibold text-slate-900">{summary}</h4>}
        </div>
        {target && onJumpToTarget && target.message_id && (
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-full border border-blue-200 bg-blue-50 px-2 py-1 text-[11px] font-semibold text-blue-700 hover:bg-blue-100"
            onClick={() => onJumpToTarget(target)}
          >
            Locate in flow
            <ArrowUpRight className="h-3 w-3" />
          </button>
        )}
      </div>

      {details_md && (
        <div
          className={clsx(
            'prose prose-slate prose-sm mt-3 max-w-[72ch] leading-relaxed text-slate-800',
            'prose-p:mb-3 prose-ul:list-disc prose-ol:list-decimal prose-ul:mb-3 prose-ol:mb-3 prose-li:my-1 prose-li:marker:text-slate-500',
            'prose-strong:text-slate-900 prose-code:rounded prose-code:bg-slate-100 prose-code:px-1.5 prose-code:py-0.5 prose-code:text-[13px] prose-code:text-slate-800',
          )}
        >
          <ReactMarkdown remarkPlugins={REMARK_PLUGINS}>{linkifySpec(details_md)}</ReactMarkdown>
        </div>
      )}

      {(() => {
        const renderedRefs = spec_refs
          .map((ref) => renderSpecLink(ref))
          .filter((node): node is JSX.Element => Boolean(node));
        if (!renderedRefs.length) return null;
        return <div className="mt-3 flex flex-wrap gap-2">{renderedRefs}</div>;
      })()}

      {!!what_if.length && (
        <div className="mt-3 space-y-1 rounded-xl bg-amber-50 p-3 text-amber-900">
          <p className="text-[11px] font-semibold uppercase tracking-wide">What-if</p>
          {what_if.map((variantItem, idx) => (
            <div key={idx} className="rounded-lg border border-amber-100 bg-white/60 p-2">
              <div className="text-xs font-semibold text-amber-800">{variantItem.variant}</div>
              {variantItem.effect && <p className="text-xs text-amber-700">Impact: {variantItem.effect}</p>}
              {variantItem.risk && <p className="text-xs text-amber-700">Risk: {variantItem.risk}</p>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
