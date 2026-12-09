/** Share only a same-site viewer link. Files and private media bytes stay local. */
export async function shareMedia(media, { notify = () => {} } = {}) {
  const id = typeof media?.id === 'string' && /^[a-f0-9]{20}$/.test(media.id) ? media.id : null;
  if (!id) throw new Error('分享链接无效');
  // A validated media identity gives a stable viewer route even when preferred
  // prefixes or SEO suffixes change. The server applies its normal redirect ACL.
  const url = new URL('/image/' + id, location.origin);
  const data = { title: String(media?.title || media?.filename || '图片').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200), url: url.href };
  let canNativeShare = typeof navigator.share === 'function' && window.isSecureContext;
  if (canNativeShare && typeof navigator.canShare === 'function') {
    try { canNativeShare = navigator.canShare(data); } catch { canNativeShare = false; }
  }
  if (canNativeShare) {
    try {
      await navigator.share(data);
      return { shared: true, method: 'native' };
    } catch (error) {
      if (error?.name === 'AbortError') return { shared: false, cancelled: true };
      // Browser or device policy can disable sharing after feature detection.
      // The copy/select fallback still gives the user a usable viewer link.
    }
  }
  if (typeof navigator.clipboard?.writeText === 'function' && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(url.href);
      notify('图片页面链接已复制');
      return { shared: true, method: 'clipboard' };
    } catch {}
  }
  selectLink(url.href);
  return { shared: true, method: 'select' };
}

function selectLink(url) {
  for (const previous of document.querySelectorAll('dialog.share-link-dialog')) previous.remove();
  const dialog = document.createElement('dialog');
  dialog.className = 'share-link-dialog';
  dialog.setAttribute('aria-labelledby', 'device-share-title');
  const title = document.createElement('h2'); title.id = 'device-share-title'; title.textContent = '分享图片页面';
  const hint = document.createElement('p'); hint.textContent = '复制下方链接。私密内容仍需要对应账号或相册访问权限。';
  const input = document.createElement('input'); input.type = 'url'; input.readOnly = true;
  input.value = url; input.setAttribute('aria-label', '图片页面链接');
  const actions = document.createElement('div'); actions.className = 'dialog-actions';
  const select = document.createElement('button'); select.type = 'button'; select.className = 'button secondary';
  select.textContent = '选择链接'; select.addEventListener('click', () => { input.focus(); input.select(); });
  const close = document.createElement('button'); close.type = 'button'; close.className = 'button primary'; close.textContent = '关闭';
  const dismiss = () => { if (typeof dialog.close === 'function' && dialog.open) dialog.close(); else dialog.remove(); };
  close.addEventListener('click', dismiss);
  actions.append(select, close); dialog.append(title, hint, input, actions); document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dismiss(); });
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else { dialog.setAttribute('open', ''); dialog.setAttribute('role', 'dialog'); }
  input.focus(); input.select();
}
