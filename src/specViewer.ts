import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import localSpecPdfs from './data/localSpecPdfs.json';
import { resolveSpecReference } from './utils/markdown';
import './spec-viewer.css';

GlobalWorkerOptions.workerSrc = workerUrl;
const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle('spec-embedded', window.parent !== window);
const ts = params.get('ts')?.replace(/^TS\s*/i, '').trim();
const version = params.get('version')?.replace(/^V/i, '').trim();
const section = params.get('section')?.trim();
const base = import.meta.env.BASE_URL;
const file = params.get('file');
const displayStandard = (id: string) => /^\d/.test(id) ? `TS ${id}` : id;
const matchingSpecs = localSpecPdfs.filter(item => file
  ? `${base}specs/${item.file}` === file
  : item.ts === ts && (!version || item.version === version));
const isRfc = /^RFC\s*\d+$/i.test(ts || '');
const spec = file || version || (isRfc && matchingSpecs.length === 1) ? matchingSpecs[0] : undefined;
const reference = resolveSpecReference({ ts, version, section });
const status = document.getElementById('spec-status')!;
const heading = document.getElementById('spec-title')!;
const versionSelect = document.getElementById('spec-version') as HTMLSelectElement;
const toolbar = document.getElementById('spec-toolbar')!;
const scrollArea = document.getElementById('spec-pages')!;
const surface = document.getElementById('spec-page')!;
const canvas = document.getElementById('spec-canvas') as HTMLCanvasElement;
const pageInput = document.getElementById('spec-page-number') as HTMLInputElement;
const pageCount = document.getElementById('spec-page-count')!;
const previous = document.getElementById('spec-previous') as HTMLButtonElement;
const next = document.getElementById('spec-next') as HTMLButtonElement;
const zoomOut = document.getElementById('spec-zoom-out') as HTMLButtonElement;
const zoomIn = document.getElementById('spec-zoom-in') as HTMLButtonElement;
const zoomLabel = document.getElementById('spec-zoom')!;
const original = document.getElementById('spec-full-document') as HTMLAnchorElement;
const officialSource = (identifier: string) => {
  const rfc = identifier.match(/^RFC\s*(\d+)$/i);
  if (rfc) return `https://www.rfc-editor.org/rfc/rfc${rfc[1]}.html`;
  if (!/^\d{2}\.\d{3}$/.test(identifier)) return undefined;
  const number = Number('1' + identifier.replace('.', ''));
  const first = Math.floor(number / 100) * 100;
  return `https://www.etsi.org/deliver/etsi_ts/${first}_${first + 99}/${number}/`;
};
const showOfficialSource = (identifier: string) => {
  const url = officialSource(identifier);
  if (!url) return;
  original.href = url;
  original.hidden = false;
  original.title = 'View official source';
  original.setAttribute('aria-label', 'View official source');
};
let documentPdf: PDFDocumentProxy | undefined;
let pageNumber = Math.max(1, Number.parseInt(params.get('page') || String(reference?.page || 1), 10) || 1);
let zoom = 1;
let renderTask: RenderTask | undefined;
let revision = 0;

const renderPage = async () => {
  if (!documentPdf) return;
  const currentRevision = ++revision;
  const scrollFraction = canvas.clientHeight ? scrollArea.scrollTop / canvas.clientHeight : 0;
  renderTask?.cancel();
  status.hidden = false;
  status.classList.toggle('sr-only', !surface.hidden);
  status.textContent = `Showing page ${pageNumber}…`;
  pageInput.value = String(pageNumber);
  previous.disabled = pageNumber <= 1;
  next.disabled = pageNumber >= documentPdf.numPages;
  zoomOut.disabled = zoom <= 0.75;
  zoomIn.disabled = zoom >= 2;
  zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
  original.href = `${base}specs/${spec!.file}#page=${pageNumber}`;
  try {
    const page = await documentPdf.getPage(pageNumber);
    if (currentRevision !== revision) return;
    const natural = page.getViewport({ scale: 1 });
    const scale = Math.min(1100, Math.max(240, scrollArea.clientWidth - 40)) / natural.width * zoom;
    const viewport = page.getViewport({ scale });
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    const renderedCanvas = document.createElement('canvas');
    renderedCanvas.width = Math.ceil(viewport.width * pixelRatio);
    renderedCanvas.height = Math.ceil(viewport.height * pixelRatio);
    renderTask = page.render({ canvas: renderedCanvas, viewport, transform: [pixelRatio, 0, 0, pixelRatio, 0, 0] });
    await renderTask.promise;
    if (currentRevision !== revision) return;
    canvas.width = renderedCanvas.width;
    canvas.height = renderedCanvas.height;
    canvas.getContext('2d')!.drawImage(renderedCanvas, 0, 0);
    canvas.style.width = `${viewport.width}px`;
    canvas.style.height = `${viewport.height}px`;
    surface.style.width = `${viewport.width}px`;
    canvas.setAttribute('aria-label', `${displayStandard(spec!.ts)}, page ${pageNumber}`);
    status.hidden = true;
    surface.hidden = false;
    scrollArea.scrollTop = scrollFraction * viewport.height;
    const content = await page.getTextContent();
    if (currentRevision === revision) document.getElementById('spec-page-text')!.textContent = content.items
      .map(item => 'str' in item ? item.str : '').join(' ');
  } catch (error) {
    if (currentRevision !== revision || (error instanceof Error && error.name === 'RenderingCancelledException')) return;
    status.hidden = false;
    status.classList.remove('sr-only');
    status.textContent = 'This page could not be displayed. Open the original PDF instead.';
  }
};

const goToPage = (value: number) => {
  if (!documentPdf) return;
  const nextPage = Number.isFinite(value) ? Math.max(1, Math.min(documentPdf.numPages, Math.trunc(value))) : pageNumber;
  if (nextPage === pageNumber) { pageInput.value = String(pageNumber); return; }
  pageNumber = nextPage;
  scrollArea.scrollTo(0, 0);
  void renderPage();
};
previous.addEventListener('click', () => goToPage(pageNumber - 1));
next.addEventListener('click', () => goToPage(pageNumber + 1));
pageInput.addEventListener('change', () => goToPage(Number(pageInput.value)));
pageInput.addEventListener('keydown', event => {
  if (event.key === 'Enter') { goToPage(Number(pageInput.value)); pageInput.blur(); }
});
zoomOut.addEventListener('click', () => { zoom = Math.max(0.75, zoom - 0.25); void renderPage(); });
zoomIn.addEventListener('click', () => { zoom = Math.min(2, zoom + 0.25); void renderPage(); });
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && window.parent !== window) {
    event.preventDefault();
    window.parent.postMessage({ type: 'callflow:spec-escape' }, window.location.origin);
  }
});
let resizeTimer: ReturnType<typeof setTimeout>;
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { void renderPage(); }, 120);
}).observe(scrollArea);

if (!spec) {
  heading.textContent = ts ? `${ts.startsWith('RFC ') ? '' : 'TS '}${ts}${version ? ` · V${version}` : ''}` : 'Specification PDF';
  status.textContent = 'This PDF version is not available. View the official source instead.';
  if (ts) showOfficialSource(ts);
  const alternatives = localSpecPdfs.filter(item => item.ts === ts)
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
  if (alternatives.length) {
    heading.textContent = `${ts?.startsWith('RFC ') ? '' : 'TS '}${ts}`;
    const requested = document.createElement('option');
    requested.textContent = `${version ? `V${version}` : 'Requested version'} · unavailable`;
    requested.value = '';
    requested.selected = true;
    requested.disabled = true;
    versionSelect.append(requested);
    for (const item of alternatives) {
      const option = document.createElement('option');
      option.value = item.version;
      option.textContent = `V${item.version}`;
      versionSelect.append(option);
    }
    versionSelect.hidden = false;
    versionSelect.addEventListener('change', () => {
      const target = new URL(window.location.href);
      target.searchParams.set('version', versionSelect.value);
      target.searchParams.delete('file');
      target.searchParams.delete('page');
      window.location.assign(target.href);
    });
  }
} else {
  const unlocatedSection = !file && section && !reference?.page;
  const sourceFormat = 'format' in spec && typeof spec.format === 'string' ? spec.format : '';
  const readingCopyNote = sourceFormat.startsWith('3GPP Word')
    ? 'PDF reading copy generated from the official 3GPP Word document for this version'
    : sourceFormat.startsWith('RFC Editor text')
      ? 'PDF reading copy generated from the official RFC Editor text, preserving the original pagination'
      : '';
  heading.textContent = `${displayStandard(spec.ts)}${spec.version ? ` · ${spec.ts.startsWith('ITU-T ') ? '' : 'V'}${spec.version}` : ''}${unlocatedSection ? ' · Full document' : ''}`;
  heading.title = [unlocatedSection ? `Section ${section} was not located; showing the full document for this version` : '', readingCopyNote].filter(Boolean).join('; ');
  if (readingCopyNote) {
    original.title = 'Open PDF reading copy';
    original.setAttribute('aria-label', 'Open PDF reading copy in a new window');
  }
  original.href = `${base}specs/${spec.file}#page=${pageNumber}`;
  original.hidden = false;
  status.textContent = 'Loading specification…';
  getDocument(`${base}specs/${spec.file}`).promise.then(pdf => {
    documentPdf = pdf;
    pageNumber = Math.min(pageNumber, pdf.numPages);
    pageInput.max = String(pdf.numPages);
    pageCount.textContent = `/ ${pdf.numPages}`;
    toolbar.hidden = false;
    return renderPage();
  }).catch(() => {
    status.textContent = 'The PDF could not be loaded. View the official source instead.';
    showOfficialSource(spec.ts);
  });
}
