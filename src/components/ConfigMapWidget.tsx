import { useState } from 'react';

interface ConfigEntry { key: string; section: string; dallas_files: string[] }

export default function ConfigMapWidget() {
  const [q, setQ] = useState('');
  const [entries, setEntries] = useState<ConfigEntry[]>([]);

  const search = async () => {
    if (!q.trim()) return;
    const res = await fetch(`/api/procedures/config-map?q=${encodeURIComponent(q)}`);
    if (res.ok) {
      const d = await res.json();
      setEntries(d.entries || []);
    }
  };

  return (
    <div className="border rounded p-4 mt-4">
      <h4 className="font-semibold mb-2">Config Map — GUI → Dallas</h4>
      <div className="flex gap-2">
        <input
          className="border rounded px-2 py-1 flex-1 text-sm"
          placeholder="e.g. gnodeb, apn, qos..."
          value={q}
          onChange={e => setQ(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && search()}
        />
        <button onClick={search} className="text-sm px-2 py-1 bg-gray-200 rounded">Search</button>
      </div>
      {entries.length > 0 && (
        <table className="mt-2 text-xs w-full">
          <thead><tr className="text-left text-gray-500"><th>Key</th><th>Section</th><th>Dallas File</th></tr></thead>
          <tbody>
            {entries.map((e, i) => (
              <tr key={i} className="border-t">
                <td className="font-mono py-1">{e.key}</td>
                <td>{e.section}</td>
                <td className="font-mono text-gray-600">{e.dallas_files.join(', ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
