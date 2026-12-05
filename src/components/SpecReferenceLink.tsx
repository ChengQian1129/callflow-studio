import { FileText } from 'lucide-react';
import type { SpecReferenceLink as SpecReference } from '../utils/markdown';

export default function SpecReferenceLink({
  reference,
  onOpen,
  className = '',
  compact = false,
}: {
  reference?: SpecReference;
  onOpen?: (url: string) => void;
  className?: string;
  compact?: boolean;
}) {
  if (!reference) return null;
  const pageLabel = reference.page ? ` · PDF page ${reference.page}` : '';
  const label = compact ? reference.label : reference.label + pageLabel;
  const external = /^https:\/\//i.test(reference.url);

  return (
    <a
      href={reference.url}
      title={`Open ${reference.label}${pageLabel}`}
      target={external ? '_blank' : undefined}
      rel={external ? 'noopener noreferrer' : undefined}
      onClick={event => {
        if (!onOpen || external) return;
        event.preventDefault();
        onOpen(reference.url);
      }}
      className={`inline-flex min-w-0 items-center gap-1 text-blue-700 hover:text-blue-900 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 ${className}`}
    >
      <FileText className="h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
    </a>
  );
}
