import { useState } from 'react';
import TCLookup from "./TCLookup";
import ConfigMapWidget from "./ConfigMapWidget";
import { Search } from 'lucide-react';

interface TraceResult {
  ie_name: string;
  source_type: string | null;
  chain: { lt_gui?: string; dallas_config?: string; runtime_field?: string } | null;
  origin: string;
  param_origin: string | null;
  l2_dallas_origins: Array<{ truth_ref: string; dallas_origin: string; source: string; dallas_absent: boolean }>;
  messages: Array<{ truth_ref: string; message: string; protocol: string; direction: string; presence: string }>;
  variants_present: Array<{ procedure: string; variant: string; dallas_tc: string }>;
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
      <h2 className="text-xl font-bold mb-4">IE Trace — Protocol to Config</h2>
      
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
              {result.origin && <> · {result.origin}</>}
            </p>
          </div>

          {result.chain && (
            <div className="border rounded p-4">
              <h4 className="font-semibold mb-2">L3 Config Chain</h4>
              <table className="w-full text-sm">
                <tbody>
                  {result.chain.lt_gui && <tr><td className="font-mono text-gray-500 pr-4">GUI:</td><td>{result.chain.lt_gui}</td></tr>}
                  {result.chain.dallas_config && <tr><td className="font-mono text-gray-500 pr-4">Dallas:</td><td className="font-mono">{result.chain.dallas_config}</td></tr>}
                  {result.chain.runtime_field && <tr><td className="font-mono text-gray-500 pr-4">Runtime:</td><td className="font-mono">{result.chain.runtime_field}</td></tr>}
                </tbody>
              </table>
            </div>
          )}

          {result.l2_dallas_origins.length > 0 && (
            <div className="border rounded p-4">
              <h4 className="font-semibold mb-2">L2 Dallas Overlay</h4>
              {result.l2_dallas_origins.map((o, i) => (
                <div key={i} className="text-sm mb-1">
                  <span className={o.dallas_absent ? 'text-red-600' : 'text-green-600'}>
                    {o.dallas_absent ? '✗ NOT ENCODED' : '✓ encoded'}
                  </span>
                  {' '}{o.dallas_origin}
                  <span className="text-gray-400 text-xs ml-2">({o.source})</span>
                </div>
              ))}
            </div>
          )}

          {result.variants_present.length > 0 && (
            <div className="border rounded p-4">
              <h4 className="font-semibold mb-2">L1 Variants ({result.variants_present.length})</h4>
              <div className="text-sm space-y-1">
                {result.variants_present.slice(0, 10).map((v, i) => (
                  <div key={i} className="font-mono text-xs">
                    {v.procedure}/{v.variant} <span className="text-gray-400">TC: {v.dallas_tc}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {result.messages.length > 0 && (
            <div className="border rounded p-4">
              <h4 className="font-semibold mb-2">L0 Messages ({result.messages.length})</h4>
              {result.messages.slice(0, 5).map((m, i) => (
                <div key={i} className="text-sm">
                  [{m.protocol}] {m.message} {m.direction} <span className="text-gray-400">({m.presence})</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      <TCLookup />
      <ConfigMapWidget />
    </div>
  );
}
