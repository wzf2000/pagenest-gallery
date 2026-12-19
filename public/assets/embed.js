// Minimal zero-dependency script for frameless /embed/* widgets.
const links = [...document.querySelectorAll('.pg-embed-link')];
const dialog = document.getElementById('pg-embed-lightbox');
const lbImg = document.getElementById('pg-embed-lb-img');
const lbTitle = document.getElementById('pg-embed-lb-title');
const lbOpen = document.getElementById('pg-embed-lb-open');
const lbClose = document.getElementById('pg-embed-lb-close');
const lbPrev = document.getElementById('pg-embed-lb-prev');
const lbNext = document.getElementById('pg-embed-lb-next');
const noDownload = document.body.dataset.noDownload === '1';

if (noDownload) {
  document.addEventListener('contextmenu', (event) => {
    if (event.target instanceof HTMLImageElement) event.preventDefault();
  });
  for (const img of document.querySelectorAll('img')) img.draggable = false;
}

if (dialog && lbImg && links.length) {
  let activeIndex = 0;

  const show = (index) => {
    activeIndex = (index + links.length) % links.length;
    const item = links[activeIndex];
    const src = item.dataset.preview || item.querySelector('img')?.currentSrc || '';
    const title = item.dataset.title || '';
    lbImg.src = src;
    lbImg.alt = title;
    if (lbTitle) lbTitle.textContent = title;
    if (lbOpen) lbOpen.href = item.href;
    if (lbPrev) lbPrev.hidden = links.length <= 1;
    if (lbNext) lbNext.hidden = links.length <= 1;
  };

  links.forEach((link, idx) => {
    if (link.dataset.video === '1') return;
    link.addEventListener('click', (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      show(idx);
      if (!dialog.open && typeof dialog.showModal === 'function') dialog.showModal();
    });
  });

  lbPrev?.addEventListener('click', () => show(activeIndex - 1));
  lbNext?.addEventListener('click', () => show(activeIndex + 1));
  lbClose?.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft' && links.length > 1) {
      event.preventDefault();
      show(activeIndex - 1);
    } else if (event.key === 'ArrowRight' && links.length > 1) {
      event.preventDefault();
      show(activeIndex + 1);
    }
  });
}
