import { useState } from 'react';
import { Search } from 'lucide-react';

interface TraceResult {
  ie_name: string;
  source_type: string | null;
  origin: string;
  param_origin: string | null;
  messages: Array<{ truth_ref: string; message: string; protocol: string; direction: string; presence: string }>;
}

export default function TraceView() {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<TraceResult | null>(null);
  const [loading, setLoading] = useState(false);

  const doTrace = async () => {
    if (!query.trim()) return;
    setLoading(true);
    try {
      const res = await fetch(`/api/procedures/trace?ie=${encodeURIComponent(query)}`);
      if (res.ok) setResult(await res.json());
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="p-6 max-w-4xl mx-auto">
      <h2 className="text-xl font-bold mb-4">IE Trace</h2>
      
      <div className="flex gap-2 mb-6">
        <input
          className="flex-1 border rounded px-3 py-2"
          placeholder="Enter IE name (e.g. 5GS mobile identity, ngKSI, GUTI...)"
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && doTrace()}
        />
        <button onClick={doTrace} className="bg-blue-600 text-white px-4 py-2 rounded flex items-center gap-1">
          <Search size={16} /> Trace
        </button>
      </div>

      {loading && <p className="text-gray-500">Tracing...</p>}

      {result && (
        <div className="space-y-4">
          <div className="bg-gray-50 rounded p-4">
            <h3 className="font-semibold text-lg">{result.ie_name}</h3>
            <p className="text-sm text-gray-600">
              Type: <span className="font-mono">{result.source_type || 'unknown'}</span>
            </p>
          </div>

          {result.messages.length > 0 && (
            <div className="border rounded p-4">
              <h4 className="font-semibold mb-2">Protocol messages ({result.messages.length})</h4>
              {result.messages.slice(0, 5).map((m, i) => (
                <div key={i} className="text-sm">
                  [{m.protocol}] {m.message} {m.direction} <span className="text-gray-400">({m.presence})</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
