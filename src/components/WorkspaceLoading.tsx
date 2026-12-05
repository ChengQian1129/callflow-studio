import { Loader2 } from 'lucide-react';

export default function WorkspaceLoading({ label }: { label: string }) {
  return <div role="status" aria-live="polite" className="flex h-full w-full flex-1 items-center justify-center gap-2 p-6 text-sm text-gray-500">
    <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />
    <span>{label}</span>
  </div>;
}
