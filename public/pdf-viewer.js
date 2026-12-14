// The app's own PDF viewer: the printed note as white pages on a soft
// background, with a slim toolbar in the app's style. Pages are drawn with
// pdf.js (served from /vendor/pdfjs) only when they come near the screen.
//
//   pdfViewer({ src, title, downloadName })  → markup
//   mountPdfViewer(root)                      → loads and draws it

const PDFJS = '/vendor/pdfjs/pdf.min.mjs';
const WORKER = '/vendor/pdfjs/pdf.worker.min.mjs';
const ZOOMS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const GAP = 16;

let pdfjsReady = null;
function loadPdfjs() {
  if (!pdfjsReady) {
    pdfjsReady = import(PDFJS).then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = WORKER;
      return lib;
    });
  }
  return pdfjsReady;
}

const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const svg = (path) => `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
const ICON = {
  minus: svg('<path d="M5 10h10"/>'),
  plus: svg('<path d="M10 5v10M5 10h10"/>'),
  fit: svg('<path d="M3 7V4h3M17 7V4h-3M3 13v3h3M17 13v3h-3"/>'),
  download: svg('<path d="M10 3v10M6 9l4 4 4-4M4 16h12"/>'),
  print: svg('<path d="M6 8V3h8v5M6 14H4V8h12v6h-2M6 12h8v5H6z"/>'),
  expand: svg('<path d="M12 3h5v5M8 17H3v-5M17 3l-6 6M3 17l6-6"/>'),
  collapse: svg('<path d="M16 9h-5V4M4 11h5v5M11 9l6-6M9 11l-6 6"/>'),
};

/** One viewer per page is drawn at a time; opening another closes the last. */
let active = null;

export function pdfViewer({ src, title = 'Document', downloadName = 'document.pdf' }) {
  return `
    <section class="pdfv" data-pdf-src="${esc(src)}" data-pdf-name="${esc(downloadName)}" aria-label="${esc(title)}">
      <div class="pdfv-bar" role="toolbar" aria-label="Document controls">
        <span class="pdfv-title">${esc(title)}</span>
        <span class="pdfv-pages-ctl">
          <label class="sr-only" for="pdfv-page">Page</label>
          <input id="pdfv-page" class="pdfv-page" type="text" inputmode="numeric" value="1" aria-label="Page number" disabled>
          <span class="pdfv-of">of <span data-pdfv-count>–</span></span>
        </span>
        <span class="pdfv-sep" aria-hidden="true"></span>
        <button class="pdfv-btn" type="button" data-pdfv="out" title="Zoom out" aria-label="Zoom out" disabled>${ICON.minus}</button>
        <span class="pdfv-zoom" data-pdfv-zoom aria-live="polite">–</span>
        <button class="pdfv-btn" type="button" data-pdfv="in" title="Zoom in" aria-label="Zoom in" disabled>${ICON.plus}</button>
        <button class="pdfv-btn" type="button" data-pdfv="fit" title="Fit to width" aria-label="Fit to width" disabled>${ICON.fit}</button>
        <span class="pdfv-spacer"></span>
        <button class="pdfv-btn" type="button" data-pdfv="download" title="Download" aria-label="Download" disabled>${ICON.download}</button>
        <button class="pdfv-btn pdfv-hide-sm" type="button" data-pdfv="print" title="Print" aria-label="Print" disabled>${ICON.print}</button>
        <button class="pdfv-btn" type="button" data-pdfv="full" title="Full screen" aria-label="Full screen">${ICON.expand}</button>
      </div>
      <div class="pdfv-scroll" tabindex="0" aria-label="${esc(title)} pages">
        <div class="pdfv-pages">
          <div class="pdfv-placeholder" aria-hidden="true"><span class="sk"></span><span class="sk"></span><span class="sk"></span><span class="sk short"></span></div>
          <p class="sr-only" role="status">Preparing the document…</p>
        </div>
      </div>
    </section>`;
}

export async function mountPdfViewer(root) {
  if (!root) return;
  active?.destroy();
  const viewer = createViewer(root);
  active = viewer;
  await viewer.load();
}

function createViewer(root) {
  const src = root.dataset.pdfSrc;
  const name = root.dataset.pdfName;
  const scroller = root.querySelector('.pdfv-scroll');
  const pagesBox = root.querySelector('.pdfv-pages');
  const pageInput = root.querySelector('.pdfv-page');
  const countNode = root.querySelector('[data-pdfv-count]');
  const zoomNode = root.querySelector('[data-pdfv-zoom]');
  const button = (key) => root.querySelector(`[data-pdfv="${key}"]`);

  let doc = null;
  let bytes = null;
  let blobUrl = null;
  let sizes = [];          // each page's size at scale 1
  let pages = [];          // { node, canvas, scale, task }
  let scale = 1;
  let fitWidth = true;
  let observer = null;
  let resizeObserver = null;
  let destroyed = false;

  const dpr = () => Math.min(window.devicePixelRatio || 1, 2);

  async function load() {
    try {
      const response = await fetch(src, { credentials: 'same-origin' });
      const type = (response.headers.get('content-type') || '').toLowerCase();
      if (!response.ok || !type.includes('pdf')) {
        let message = `The document could not be prepared (${response.status}).`;
        try { const body = await response.json(); message = body.error || message; } catch { /* not JSON */ }
        throw new Error(message);
      }
      bytes = new Uint8Array(await response.arrayBuffer());
      const pdfjs = await loadPdfjs();
      // pdf.js takes ownership of the bytes it is given, so it gets a copy.
      doc = await pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
      if (destroyed) { doc.destroy(); return; }
      for (let i = 1; i <= doc.numPages; i += 1) {
        const page = await doc.getPage(i);
        const { width, height } = page.getViewport({ scale: 1 });
        sizes.push({ width, height });
      }
      build();
    } catch (error) {
      if (!destroyed) showError(error.message || 'The document could not be shown.');
    }
  }

  function build() {
    countNode.textContent = doc.numPages;
    pageInput.disabled = false;
    root.querySelectorAll('.pdfv-btn').forEach((b) => { b.disabled = false; });
    pagesBox.innerHTML = sizes.map((_, i) => `<div class="pdfv-page-sheet" data-page="${i + 1}" aria-label="Page ${i + 1}"></div>`).join('');
    pages = [...pagesBox.children].map((node) => ({ node, canvas: null, scale: 0, task: null }));
    scale = fitScale();
    layout();

    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) draw(Number(entry.target.dataset.page) - 1);
      }
    }, { root: scroller, rootMargin: '600px 0px' });
    pages.forEach((p) => observer.observe(p.node));

    scroller.addEventListener('scroll', trackPage, { passive: true });
    resizeObserver = new ResizeObserver(() => { if (fitWidth) setScale(fitScale(), true); });
    resizeObserver.observe(scroller);
    wireControls();
  }

  function fitScale() {
    const width = scroller.clientWidth - GAP * 2;
    const widest = Math.max(...sizes.map((s) => s.width));
    return Math.max(0.3, Math.min(3, width / widest));
  }

  function layout() {
    pages.forEach((p, i) => {
      p.node.style.width = `${Math.floor(sizes[i].width * scale)}px`;
      p.node.style.height = `${Math.floor(sizes[i].height * scale)}px`;
    });
    zoomNode.textContent = `${Math.round(scale * 100)}%`;
  }

  async function draw(index) {
    const p = pages[index];
    if (!p || p.scale === scale || destroyed) return;
    p.task?.cancel();
    const wanted = scale;
    const page = await doc.getPage(index + 1);
    const viewport = page.getViewport({ scale: wanted * dpr() });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const task = page.render({ canvasContext: canvas.getContext('2d'), viewport });
    p.task = task;
    try {
      await task.promise;
    } catch { return; } // cancelled by a newer zoom
    if (destroyed || wanted !== scale) return;
    p.node.replaceChildren(canvas);
    p.canvas = canvas;
    p.scale = wanted;
    p.task = null;
  }

  /** Changes the zoom, keeping the same part of the document in view. */
  function setScale(next, keepFit = false) {
    next = Math.max(0.3, Math.min(3, next));
    if (Math.abs(next - scale) < 0.005) return;
    const ratio = scroller.scrollTop / Math.max(1, scroller.scrollHeight);
    scale = next;
    fitWidth = keepFit;
    pages.forEach((p) => { p.scale = 0; p.task?.cancel(); });
    layout();
    scroller.scrollTop = ratio * scroller.scrollHeight;
    // Redraw what is on screen now; the observer handles the rest on scroll.
    pages.forEach((p, i) => {
      const top = p.node.offsetTop - scroller.scrollTop;
      if (top < scroller.clientHeight + 600 && top + p.node.offsetHeight > -600) draw(i);
    });
  }

  function step(direction) {
    const current = Math.round(scale * 100) / 100;
    const next = direction > 0 ? ZOOMS.find((z) => z > current + 0.01) : [...ZOOMS].reverse().find((z) => z < current - 0.01);
    if (next) setScale(next);
  }

  function trackPage() {
    const middle = scroller.scrollTop + scroller.clientHeight / 3;
    let current = 1;
    for (const p of pages) {
      if (p.node.offsetTop <= middle) current = Number(p.node.dataset.page);
    }
    if (document.activeElement !== pageInput) pageInput.value = current;
  }

  function goTo(number) {
    const p = pages[Math.max(1, Math.min(pages.length, number)) - 1];
    if (p) scroller.scrollTo({ top: p.node.offsetTop - GAP, behavior: 'smooth' });
  }

  function blob() {
    if (!blobUrl) blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    return blobUrl;
  }

  function download() {
    const a = document.createElement('a');
    a.href = blob();
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
  }

  /** Prints through the browser's own PDF printing, from a hidden frame. */
  function print() {
    const frame = document.createElement('iframe');
    frame.className = 'pdfv-print-frame';
    frame.src = blob();
    frame.addEventListener('load', () => {
      try { frame.contentWindow.focus(); frame.contentWindow.print(); } catch { window.open(blob(), '_blank'); }
      setTimeout(() => frame.remove(), 60000);
    });
    document.body.append(frame);
  }

  function setFull(on) {
    root.classList.toggle('full', on);
    document.body.classList.toggle('doc-expanded', on);
    const full = button('full');
    full.innerHTML = on ? ICON.collapse : ICON.expand;
    full.title = on ? 'Close full screen (Esc)' : 'Full screen';
    full.setAttribute('aria-label', full.title);
    if (doc && fitWidth) requestAnimationFrame(() => setScale(fitScale(), true));
    scroller.focus({ preventScroll: true });
  }

  function onKey(event) {
    if (!document.body.contains(root)) { destroy(); return; }
    if (event.key === 'Escape' && root.classList.contains('full')) { setFull(false); return; }
    if (!root.contains(document.activeElement) || event.target === pageInput) return;
    if ((event.key === '+' || event.key === '=') && !event.ctrlKey) { event.preventDefault(); step(1); }
    if (event.key === '-' && !event.ctrlKey) { event.preventDefault(); step(-1); }
  }

  function wireControls() {
    button('in').addEventListener('click', () => step(1));
    button('out').addEventListener('click', () => step(-1));
    button('fit').addEventListener('click', () => setScale(fitScale(), true));
    button('download').addEventListener('click', download);
    button('print').addEventListener('click', print);
    pageInput.addEventListener('change', () => goTo(Number(pageInput.value) || 1));
    pageInput.addEventListener('keydown', (event) => { if (event.key === 'Enter') { pageInput.blur(); goTo(Number(pageInput.value) || 1); } });
    pageInput.addEventListener('focus', () => pageInput.select());
  }

  function showError(message) {
    pagesBox.innerHTML = `<div class="pdfv-error" role="alert">
      <b>The document could not be shown</b>
      <p>${esc(message)}</p>
      <div class="pdfv-error-actions">
        <button class="btn" type="button" data-pdfv-retry>Try again</button>
        <a class="btn" href="${esc(src.replace(/[?&]inline=1/, ''))}" download>Download instead</a>
      </div></div>`;
    pagesBox.querySelector('[data-pdfv-retry]').addEventListener('click', () => {
      pagesBox.innerHTML = '<div class="pdfv-placeholder" aria-hidden="true"><span class="sk"></span><span class="sk"></span><span class="sk"></span></div>';
      load();
    });
  }

  function destroy() {
    destroyed = true;
    observer?.disconnect();
    resizeObserver?.disconnect();
    document.removeEventListener('keydown', onKey);
    pages.forEach((p) => p.task?.cancel());
    doc?.destroy();
    if (blobUrl) setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    document.body.classList.remove('doc-expanded');
    if (active === viewer) active = null;
  }

  // Full screen works before the document has loaded, too.
  button('full').addEventListener('click', () => setFull(!root.classList.contains('full')));
  document.addEventListener('keydown', onKey);

  const viewer = { load, destroy };
  return viewer;
}
