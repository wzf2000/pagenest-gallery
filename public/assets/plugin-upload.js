import { mountChallenge } from './abuse-ui.js';

const config = JSON.parse(document.getElementById('plugin-config').textContent);
const form = document.getElementById('plugin-form');
const files = document.getElementById('plugin-files');
const visibility = document.getElementById('plugin-visibility');
const submit = document.getElementById('plugin-submit');
const status = document.getElementById('plugin-status');
const selection = document.getElementById('plugin-selection');
const results = document.getElementById('plugin-results');
const peer = config.mode === 'popup' ? window.opener : (window.parent === window ? null : window.parent);
const state = { site: {}, user: null, routeVersion: 0, routeController: new AbortController() };
let connected = false, busy = false, csrf = '', challenge = null, outcomeLocked = false;
let lastResult = null, returnTimer = null;

function report(message, kind = '') { status.textContent = message; status.dataset.kind = kind; }
function post(type, extra = {}) {
  if (peer) peer.postMessage({ type, channel: config.channel, ...extra }, config.parentOrigin);
}
function controls(enabled) { files.disabled = visibility.disabled = submit.disabled = !enabled || outcomeLocked; }
function element(tag, className = '', text = '') {
  const node = document.createElement(tag); node.className = className; node.textContent = String(text); return node;
}
async function session() {
  // Establish one browser session before fetching other public state; parallel
  // first requests could otherwise race their Set-Cookie response.
  const response = await fetch('/api/session', { credentials: 'same-origin', cache: 'no-store' });
  const body = await response.json();
  if (!response.ok || typeof body.csrf !== 'string') throw new Error('无法建立上传会话，请重新登录图床。');
  if (config.requiresLogin && !body.user) throw new Error('请先在图床登录。若浏览器阻止第三方 Cookie，请改用新窗口上传。');
  csrf = body.csrf; state.user = body.user;
  const siteResponse = await fetch('/api/site', { credentials: 'same-origin', cache: 'no-store' });
  const site = await siteResponse.json();
  if (!siteResponse.ok || !site.site || typeof site.site !== 'object') throw new Error('无法读取图床上传设置，请稍后重试。');
  state.site = site.site;
  challenge = await mountChallenge({ state, el: element }, document.getElementById('plugin-challenge'), 'upload');
}
window.addEventListener('message', async (event) => {
  if (event.source !== peer || event.origin !== config.parentOrigin || !event.data || event.data.channel !== config.channel) return;
  if (event.data.type === 'gallery:plugin:ack' && lastResult && event.data.result_id === lastResult.result_id) {
    clearTimeout(returnTimer); report('链接已返回原网站，可关闭此窗口。'); return;
  }
  if (event.data.type !== 'gallery:plugin:init' || connected) return;
  connected = true;
  try { await session(); controls(true); report('连接已确认，请选择要上传的图片。'); post('gallery:plugin:connected'); }
  catch (error) { report(error.message, 'error'); post('gallery:plugin:error', { message: error.message }); }
});
document.getElementById('plugin-origin').textContent = '返回网站：' + config.parentOrigin;
if (!peer) report('请从已获授权的网站点击上传按钮打开此页面。', 'error');
else { post('gallery:plugin:ready'); setTimeout(() => { if (!connected) report('未收到原网站的连接确认，请关闭后重新打开。', 'error'); }, 10000); }
files.addEventListener('change', () => {
  selection.textContent = files.files.length ? Array.from(files.files, (file) => file.name).join('、') : '尚未选择图片';
});
function mediaUrl(value, id, variant) {
  if (typeof value !== 'string') throw new Error('上传结果格式无效。');
  const url = new URL(value, config.galleryOrigin);
  if (url.origin !== config.galleryOrigin || url.username || url.password || url.search || url.hash || url.pathname !== '/media/' + id + '/' + variant) throw new Error('上传结果链接无效。');
  return url.href;
}
function projected(item) {
  if (!item || typeof item.id !== 'string' || !/^[a-f0-9]{20}$/.test(item.id)) throw new Error('上传结果标识无效。');
  return { id: item.id, url: mediaUrl(item.url, item.id, 'original'),
    // The stable canonical viewer is always accepted and the server may
    // redirect it to the configured prefix/SEO URL after checking access.
    viewer_url: new URL('/image/' + item.id, config.galleryOrigin).href,
    thumb_url: mediaUrl(item.thumb_url, item.id, 'thumb'), title: typeof item.title === 'string' ? item.title.slice(0, 200) : '' };
}
function returnLinks() {
  if (!lastResult) return;
  post('gallery:plugin:result', lastResult);
  report('图片已上传，正在将链接返回原网站…');
  clearTimeout(returnTimer);
  returnTimer = setTimeout(() => report('图片已经上传。若原网站尚未插入，可点击“重新返回链接”；请勿重复上传。'), 1800);
}
function displayResults(items) {
  results.replaceChildren();
  results.append(element('p', '', '已上传 ' + items.length + ' 张图片。也可以复制直链：'));
  const output = document.createElement('textarea'); output.readOnly = true; output.setAttribute('aria-label', '图片直链'); output.value = items.map((item) => item.url).join('\n');
  const retry = element('button', '', '重新返回链接'); retry.type = 'button'; retry.id = 'plugin-return-again'; retry.addEventListener('click', returnLinks);
  results.append(output, retry, element('p', 'muted', '该操作只返回本次已上传的链接，不会重新上传文件。')); results.hidden = false;
}
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!connected || busy || !csrf || outcomeLocked) return;
  const chosen = Array.from(files.files);
  if (!chosen.length || chosen.length > config.maxBatch) { report('请选择 1–' + config.maxBatch + ' 张图片。', 'error'); return; }
  if (chosen.some((file) => file.size > config.maxUploadBytes)) { report('所选图片超过图床单文件大小限制。', 'error'); return; }
  busy = true; controls(false); report('正在上传，请保留此窗口…');
  let requestStarted = false, responseReceived = false, accepted = false, uncertainResponse = false;
  try {
    const body = new FormData();
    chosen.forEach((file) => body.append('files[]', file)); body.append('visibility', visibility.value);
    const proof = await challenge?.token(); if (proof) body.append('captcha_token', proof);
    requestStarted = true;
    const response = await fetch('/api/images', { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': csrf }, body });
    responseReceived = true; accepted = response.ok; uncertainResponse = response.status >= 500;
    const data = await response.json();
    if (!response.ok) throw new Error(typeof data.error?.message === 'string' ? data.error.message : '上传未完成，请检查设置后重试。');
    outcomeLocked = true;
    if (!Array.isArray(data.items) || !data.items.length || data.items.length > config.maxBatch) throw new Error('服务已接收上传，但结果格式无法确认。');
    // Only a vetted projection leaves this document. Guest delete capabilities
    // and challenge proofs are never persisted or posted to the parent.
    const items = data.items.map(projected);
    lastResult = { result_id: Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join(''), items };
    displayResults(items); form.reset(); selection.textContent = '尚未选择图片'; returnLinks();
  } catch (error) {
    if (accepted || uncertainResponse || requestStarted && !responseReceived) {
      outcomeLocked = true;
      report('上传请求已发送，但暂时无法确认返回结果。请先在图床核对本次文件；本窗口不会自动重传。' + (lastResult ? ' 可以重新返回已上传链接。' : ''), 'error');
    } else report(error.message || '上传未完成，请检查后重试。', 'error');
  } finally { challenge?.reset(); busy = false; controls(true); }
});
window.addEventListener('pagehide', () => { clearTimeout(returnTimer); state.routeController.abort(); challenge?.destroy(); });
