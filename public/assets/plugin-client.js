/* Explicit external uploader: include this script, then add
 * <button type="button" data-gallery-upload data-target="#editor">上传图片</button>.
 * The gallery must allow the embedding page's exact origin first.
 */
(() => {
  'use strict';
  const script = document.currentScript;
  if (!script) return;
  const galleryOrigin = new URL(script.src, document.baseURI).origin;
  if (!/^https?:$/.test(new URL(galleryOrigin).protocol)) return;
  function token() { return Array.from(crypto.getRandomValues(new Uint8Array(24)), (x) => x.toString(16).padStart(2, '0')).join(''); }
  function validMediaLink(value, id, variant) {
    if (typeof value !== 'string') return false;
    try { const u = new URL(value); return u.origin === galleryOrigin && !u.username && !u.password && !u.search && !u.hash && u.pathname === '/media/' + id + '/' + variant; } catch { return false; }
  }
  function statusNode(button) {
    let node = button.nextElementSibling;
    if (!node?.matches('[data-gallery-status]')) { node = document.createElement('span'); node.dataset.galleryStatus = ''; node.setAttribute('role', 'status'); button.after(node); }
    return node;
  }
  function textFor(items, format) {
    return items.map((item) => {
      const title = item.title.replace(/[\[\]<>"'\r\n]/g, '').replace(/&/g, '&amp;');
      if (format === 'html') return '<img src="' + item.url + '" alt="' + title + '">';
      if (format === 'bbcode') return '[img]' + item.url + '[/img]';
      if (format === 'url') return item.url;
      return '![' + title + '](' + item.url + ')';
    }).join('\n');
  }
  document.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest('[data-gallery-upload]') : null;
    if (!button || button.disabled) return;
    event.preventDefault();
    if (!/^https?:$/.test(location.protocol) || location.origin === 'null') return;
    let target = null;
    try { target = button.dataset.target ? document.querySelector(button.dataset.target) : null; } catch { return; }
    if (target && !(target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement && ['text', 'search', 'url', 'tel', 'email'].includes(target.type))) return;
    const channel = token();
    const mode = button.dataset.mode === 'iframe' ? 'iframe' : 'popup';
    const url = new URL('/upload-plugin', galleryOrigin);
    url.search = new URLSearchParams({ parent_origin: location.origin, channel, mode }).toString();
    const status = statusNode(button); status.textContent = ' 正在连接图床…'; button.disabled = true;
    let peer = null; let overlay = null; let timer = null; let watcher = null; let finished = false;
    const close = () => {
      if (finished) return; finished = true; clearTimeout(timer); clearInterval(watcher); window.removeEventListener('message', receive); button.disabled = false;
      if (overlay) overlay.remove(); else if (peer && !peer.closed) peer.close();
    };
    const receive = (message) => {
      const data = message.data;
      if (message.origin !== galleryOrigin || message.source !== peer || !data || data.channel !== channel || typeof data.type !== 'string') return;
      if (data.type === 'gallery:plugin:ready') { peer.postMessage({ type: 'gallery:plugin:init', channel }, galleryOrigin); return; }
      if (data.type === 'gallery:plugin:connected') { clearTimeout(timer); status.textContent = ' 请在上传窗口选择图片。'; return; }
      if (data.type === 'gallery:plugin:error') { status.textContent = ' ' + (typeof data.message === 'string' ? data.message.slice(0, 300) : '无法连接图床，请先登录。'); return; }
      if (data.type !== 'gallery:plugin:result' || !Array.isArray(data.items) || !data.items.length || data.items.length > 100) return;
      if (typeof data.result_id !== 'string' || !/^[a-f0-9]{32}$/.test(data.result_id)) return;
      const projected = [];
      for (const item of data.items) {
        if (!item || typeof item.id !== 'string' || !/^[a-f0-9]{20}$/.test(item.id)
            || !validMediaLink(item.url, item.id, 'original') || !validMediaLink(item.thumb_url, item.id, 'thumb')) return;
        // Ignore any alternate viewer URL. The immutable canonical route is
        // strictly associated with the validated media identifier.
        projected.push({ url: item.url, viewer_url: new URL('/image/' + item.id, galleryOrigin).href,
          thumb_url: item.thumb_url, title: typeof item.title === 'string' ? item.title.slice(0, 200) : '' });
      }
      const items = projected; const text = textFor(items, button.dataset.format || 'markdown');
      try {
        if (target) {
          const before = target.selectionStart; const after = target.selectionEnd;
          if (typeof before === 'number' && typeof after === 'number') target.setRangeText(text, before, after, 'end');
          else target.value += text;
          target.dispatchEvent(new Event('input', { bubbles: true })); target.focus();
        }
        button.dispatchEvent(new CustomEvent('gallery:uploaded', { bubbles: true, detail: { items, text } }));
        peer.postMessage({ type: 'gallery:plugin:ack', channel, result_id: data.result_id }, galleryOrigin);
        status.textContent = ' 已插入 ' + items.length + ' 张图片。'; close();
      } catch {
        status.textContent = ' 图片已上传，但当前编辑框未能插入。请在上传窗口复制已有链接，不要重复上传。';
      }
    };
    window.addEventListener('message', receive);
    if (mode === 'iframe') {
      overlay = document.createElement('dialog'); overlay.dataset.galleryDialog = '';
      const frame = document.createElement('iframe'); frame.title = '上传图片'; frame.src = url.href; frame.referrerPolicy = 'no-referrer'; frame.setAttribute('width', String(Math.max(240, Math.min(640, window.innerWidth - 72)))); frame.setAttribute('height', String(Math.max(300, Math.min(680, window.innerHeight - 120))));
      const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = '关闭'; cancel.addEventListener('click', close);
      overlay.append(frame, cancel); document.body.append(overlay); overlay.addEventListener('cancel', close); overlay.showModal(); peer = frame.contentWindow;
    } else {
      peer = window.open(url.href, 'gallery-upload-' + channel, 'popup,width=680,height=760');
      if (!peer) { status.textContent = ' 浏览器阻止了上传窗口，请允许弹窗后重试。'; close(); return; }
      watcher = setInterval(() => { if (peer.closed) { status.textContent = ' 上传窗口已关闭。'; close(); } }, 500);
    }
    timer = setTimeout(() => {
      status.textContent = ' 无法连接。请先在图床登录并确认本站已获准使用上传插件。';
      const login = document.createElement('a'); login.href = new URL('/login', galleryOrigin).href; login.target = '_blank'; login.rel = 'noopener'; login.textContent = ' 登录图床'; status.append(login); close();
    }, 12000);
  });
})();
