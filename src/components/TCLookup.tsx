import { useState } from 'react';

interface TCEntry {
  procedure: string;
  variant: string;
  name: string;
  dallas_tc: string;
}

export default function TCLookup() {
  const [tcId, setTcId] = useState('');
  const [results, setResults] = useState<TCEntry[]>([]);

  const lookup = async () => {
    if (!tcId.trim()) return;
    const res = await fetch(`/api/procedures/tc-lookup?tc=${tcId.trim()}`);
    if (res.ok) {
      const d = await res.json();
      setResults(d.variants || []);
    }
  };

  return (
    <div className="border rounded p-4 mt-4">
      <h4 className="font-semibold mb-2">TC ID Lookup</h4>
      <div className="flex gap-2">
        <input
          className="border rounded px-2 py-1 w-24 text-sm"
          placeholder="e.g. 501"
          value={tcId}
          onChange={e => setTcId(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && lookup()}
        />
        <button onClick={lookup} className="text-sm px-2 py-1 bg-gray-200 rounded">Lookup</button>
      </div>
      {results.length > 0 && (
        <div className="mt-2 text-sm space-y-1">
          {results.map((r, i) => (
            <div key={i} className="font-mono text-xs">
              <span className="text-blue-600">{r.procedure}/{r.variant}</span>
              <span className="text-gray-500 ml-2">{r.name}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
