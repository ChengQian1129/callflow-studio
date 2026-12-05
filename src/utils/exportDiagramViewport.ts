/** Capture the visible diagram, retaining scroll offsets without mounting all rows. */
export async function exportDiagramViewport(viewport: HTMLElement): Promise<string> {
  const { toPng } = await import('html-to-image');
  const width = viewport.clientWidth;
  const height = viewport.clientHeight;
  if (!width || !height) throw new Error('The flow diagram is not visible. Return to Preview and try again.');
  const snapshot = viewport.cloneNode(true) as HTMLElement;
  Object.assign(snapshot.style, {
    position: 'fixed', left: '0', top: '0', width: `${width}px`, height: `${height}px`,
    overflow: 'hidden', flex: 'none', pointerEvents: 'none', zIndex: '-1',
  });
  snapshot.setAttribute('aria-hidden', 'true');
  const content = snapshot.firstElementChild as HTMLElement | null;
  if (content) {
    // Keep the rasterized surface bounded: a 100,000px translated layer can
    // render blank in Chromium even when its outer viewport is small.
    content.style.height = `${height}px`;
    content.style.minHeight = '0';
    content.style.overflow = 'hidden';
    content.style.transform = `translateX(${-viewport.scrollLeft}px)`;
    for (const child of Array.from(content.children) as HTMLElement[]) {
      if (child.classList.contains('sticky')) continue;
      if (child.style.top) child.style.top = `${parseFloat(child.style.top) - viewport.scrollTop}px`;
    }
    content.querySelectorAll<HTMLElement>('.sticky').forEach(header => { header.style.top = '0'; });
  }
  document.body.append(snapshot);
  try {
    const dataUrl = await toPng(snapshot, {
      width, height, pixelRatio: 1, backgroundColor: '#ffffff', skipFonts: true,
      style: { position: 'relative', left: '0', top: '0', zIndex: '0', fontFamily: 'Arial, "Microsoft YaHei", sans-serif' },
    });
    if (!dataUrl.startsWith('data:image/png;base64,')) throw new Error('PNG export failed. Please try again.');
    return dataUrl;
  } finally {
    snapshot.remove();
  }
}
