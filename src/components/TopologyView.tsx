import { useId } from 'react';
import type { ServiceTopology } from '../utils/procedureTopology';

interface Props {
  services: ServiceTopology[];
  selectedService?: string;
  selectedTemplate?: string;
  onSelectService?: (id: string) => void;
  onSelectTemplate?: (id: string) => void;
  loading?: boolean;
  error?: string;
  onReload?: () => void;
}

function Requirements({ title, values }: { title: string; values: Record<string, string> }) {
  return <section className="min-w-0">
    <h4 className="mb-1 text-xs font-semibold text-slate-700">{title}</h4>
    {Object.keys(values).length ? <dl className="divide-y divide-slate-100">
      {Object.entries(values).map(([name, status]) => <div key={name} className="flex flex-wrap justify-between gap-x-3 gap-y-1 py-1 text-xs">
        <dt className="min-w-0 break-words text-slate-700">{name}</dt>
        <dd className="text-slate-600">{status}</dd>
      </div>)}
    </dl> : <p className="text-xs text-slate-500">No requirements supplied.</p>}
  </section>;
}

export default function TopologyView({ services, selectedService, selectedTemplate, onSelectService, onSelectTemplate, loading, error, onReload }: Props) {
  const templateId = useId();
  const service = services.find(item => item.id === selectedService);
  const template = service?.templates.find(item => item.id === selectedTemplate) || service?.templates[0];

  if (loading) return <p role="status" className="py-2 text-xs text-slate-600">Loading topology templates…</p>;
  if (error) return <div role="alert" className="space-y-2 py-2 text-xs text-slate-700">
    <p>{error}</p>
    {onReload && <button type="button" onClick={onReload} className="rounded border border-slate-300 px-2 py-1 text-blue-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">Retry topology loading</button>}
  </div>;
  if (!services.length) return <p role="status" className="py-2 text-xs text-slate-600">No topology templates are available.</p>;

  return <div className="max-h-[45vh] space-y-3 overflow-y-auto pr-1" role="region" aria-label="Service topology templates">
    <div className="flex flex-wrap gap-1.5" role="group" aria-label="Topology services">
      {services.map(item => <button key={item.id} type="button" aria-pressed={service?.id === item.id}
        onClick={() => onSelectService?.(item.id)}
        className={`rounded border px-2 py-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${service?.id === item.id ? 'border-blue-300 bg-blue-50 text-blue-800' : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'}`}
      >{item.name}</button>)}
    </div>
    {!service ? <p className="text-xs text-slate-600">Select a service to inspect its templates.</p> : !template ?
      <p role="status" className="text-xs text-slate-600">No active templates are supplied for {service.name}.</p> : <>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={templateId} className="text-xs font-medium text-slate-700">Active template</label>
        <select id={templateId} value={template.id} onChange={event => onSelectTemplate?.(event.target.value)}
          className="min-w-0 max-w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
          {service.templates.map((item, index) => <option key={item.id} value={item.id}>Template {index + 1}</option>)}
        </select>
      </div>
      <div className="grid grid-cols-1 gap-x-8 gap-y-3 sm:grid-cols-2">
        <Requirements title="SUT requirements" values={template.sut} />
        <Requirements title="Simulator requirements" values={template.simulator} />
      </div>
      <dl className="space-y-1 border-t border-slate-200 pt-2 text-xs">
        <div><dt className="inline font-medium text-slate-700">Required interfaces: </dt><dd className="inline break-words text-slate-600">{template.requiredInterfaces.join(', ') || 'None supplied'}</dd></div>
        <div><dt className="inline font-medium text-slate-700">Optional interfaces: </dt><dd className="inline break-words text-slate-600">{template.optionalInterfaces.join(', ') || 'None supplied'}</dd></div>
      </dl>
      <p className="text-xs text-slate-500">Template requirements only; interface endpoints are not supplied.</p>
    </>}
  </div>;
}
