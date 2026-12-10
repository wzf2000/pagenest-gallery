// Optional, explicitly configured challenge providers. No script is loaded by
// an import or a disabled policy; remote URLs are fixed below, never user input.
const ACTIONS = ['register', 'login', 'upload'];
const PROVIDER_NAMES = { turnstile: 'Cloudflare Turnstile', hcaptcha: 'hCaptcha', recaptcha: 'Google reCAPTCHA v3' };
const ACTION_NAMES = { register: '注册', login: '密码登录', upload: '上传' };
const scripts = new Map();
const VERIFY_TIMEOUT = 15000;

function make(ctx, tag, className = '', text = '') { return ctx.el(tag, className, text); }
function policy(ctx) { return ctx.state.site?.abuse || {}; }
function current(ctx, root, actor, version) {
  return root.isConnected && ctx.state.user?.id === actor && ctx.state.routeVersion === version;
}
function globalApi(provider) {
  const api = provider === 'turnstile' ? globalThis.turnstile : provider === 'hcaptcha' ? globalThis.hcaptcha : globalThis.grecaptcha;
  const method = provider === 'recaptcha' ? 'execute' : 'render';
  return api && typeof api[method] === 'function' ? api : null;
}
function scriptUrl(provider, siteKey) {
  if (provider === 'turnstile') return 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  if (provider === 'hcaptcha') return 'https://js.hcaptcha.com/1/api.js?render=explicit';
  if (provider === 'recaptcha') return 'https://www.google.com/recaptcha/api.js?render=' + encodeURIComponent(siteKey);
  throw new Error('验证码服务配置暂不可用，请联系管理员。');
}
function loadProvider(provider, siteKey) {
  const existing = globalApi(provider);
  if (existing) return Promise.resolve(existing);
  const source = scriptUrl(provider, siteKey);
  if (scripts.has(source)) return scripts.get(source);
  const promise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = source; script.async = true; script.defer = true;
    script.referrerPolicy = 'strict-origin-when-cross-origin';
    let settled = false;
    const finish = (error = null) => {
      if (settled) return; settled = true; clearTimeout(timer);
      script.onload = null; script.onerror = null;
      const api = globalApi(provider);
      if (error || !api) { script.remove(); scripts.delete(source); reject(error || new Error('验证码加载失败，请稍后重试。')); }
      else resolve(api);
    };
    const timer = setTimeout(() => finish(new Error('验证码加载超时，请检查网络后重试。')), VERIFY_TIMEOUT);
    script.onload = () => finish(); script.onerror = () => finish(new Error('验证码加载失败，请检查网络后重试。'));
    document.head.append(script);
  });
  scripts.set(source, promise);
  return promise;
}
function bounded(promise, timeout = VERIFY_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('验证码验证超时，请重试。')), timeout);
    Promise.resolve(promise).then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}
function keyAllowed(value) { return typeof value === 'string' && /^[A-Za-z0-9_-]{8,256}$/.test(value); }
function tokenAllowed(value) { return typeof value === 'string' && value.length >= 1 && value.length <= 4096 && !/[\x00-\x20\x7f]/.test(value); }

/**
 * Mount only for a selected browser action. Call token() immediately before
 * submission, reset() after every attempted submission, and destroy() on exit.
 */
export async function mountChallenge(ctx, container, action) {
  const config = policy(ctx);
  if (config.captcha_enabled !== true || !Array.isArray(config.captcha_actions) || !config.captcha_actions.includes(action)) {
    return { token: async () => '', reset() {}, destroy() {} };
  }
  if (!ACTIONS.includes(action) || !Object.hasOwn(PROVIDER_NAMES, config.provider) || !keyAllowed(config.site_key)) {
    throw new Error('验证码服务配置暂不可用，请联系管理员。');
  }
  const actor = ctx.state.user?.id; const version = ctx.state.routeVersion;
  const provider = config.provider; const siteKey = config.site_key;
  const root = make(ctx, 'div', 'captcha-challenge'); root.dataset.captchaProvider = provider;
  const label = make(ctx, 'p', 'muted form-hint', provider === 'recaptcha' ? '提交时将进行安全验证。' : '请完成下方安全验证。');
  const widget = make(ctx, 'div', 'captcha-widget');
  const status = make(ctx, 'p', 'muted form-hint'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  root.append(label, widget, status); container.append(root);
  let destroyed = false; let widgetId = null; let api = null; let value = ''; let valueAt = 0; let pending = null;
  const active = () => !destroyed && current(ctx, container, actor, version);
  const clear = () => { value = ''; valueAt = 0; };
  const display = message => { if (active()) status.textContent = message; };
  const removeWidget = () => {
    if (api && widgetId !== null && typeof api.remove === 'function') { try { api.remove(widgetId); } catch {} }
    widgetId = null; root.remove();
  };
  const destroyedError = () => new Error('页面或登录状态已变化，请重新打开表单。');
  const destroy = () => { if (destroyed) return; destroyed = true; clear(); removeWidget(); };
  const signal = ctx.state.routeController?.signal;
  signal?.addEventListener('abort', destroy, { once: true });
  const abortCleanup = () => signal?.removeEventListener('abort', destroy);
  const reset = () => {
    clear();
    if (!active()) return;
    if (api && widgetId !== null && typeof api.reset === 'function') { try { api.reset(widgetId); } catch {} }
    display('请重新完成安全验证。');
  };
  try {
    api = await loadProvider(provider, siteKey);
    if (!active()) { destroy(); throw destroyedError(); }
    if (provider === 'recaptcha') {
      if (typeof api.ready !== 'function') throw new Error('验证码服务加载不完整，请重试。');
      await bounded(new Promise(resolve => api.ready(resolve)));
      if (!active()) { destroy(); throw destroyedError(); }
    } else {
      const options = {
        sitekey: siteKey,
        callback: token => { if (!active()) return; if (!tokenAllowed(token)) { clear(); display('验证码响应无效，请重试。'); return; } value = token; valueAt = Date.now(); display('安全验证已完成。'); },
        'expired-callback': () => { clear(); display('验证码已过期，请重新验证。'); },
        'error-callback': () => { clear(); display('安全验证暂不可用，请检查网络后重试。'); return true; },
      };
      if (provider === 'turnstile') { options.action = action; options.theme = 'auto'; options.size = 'flexible'; }
      widgetId = api.render(widget, options);
      if (!active()) { destroy(); throw destroyedError(); }
    }
  } catch (error) {
    clear(); display(error?.message || '安全验证暂不可用，请稍后重试。');
    abortCleanup(); destroy(); throw error;
  }
  return {
    async token() {
      if (!active()) { destroy(); throw destroyedError(); }
      if (provider === 'recaptcha') {
        if (pending) return pending;
        pending = bounded(api.execute(siteKey, { action })).then(result => {
          if (!active()) throw destroyedError();
          if (!tokenAllowed(result)) throw new Error('验证码响应无效，请重试。');
          return result;
        }).catch(error => { display(error?.message || '安全验证失败，请重试。'); throw error; }).finally(() => { pending = null; });
        return pending;
      }
      if (!tokenAllowed(value) || valueAt < Date.now() - 110000) { reset(); throw new Error('请先完成安全验证。'); }
      return value;
    },
    reset,
    destroy() { abortCleanup(); destroy(); },
  };
}

/** Administrator-only policy editor. Provider secrets stay in server files. */
export async function renderAbuseAdmin(ctx, container, version = ctx.state.routeVersion) {
  const actor = ctx.state.user?.id;
  const section = make(ctx, 'section', 'pg-settings-card management-page-editor abuse-settings'); section.dataset.abuseSettings = '';
  const head = make(ctx, 'div', 'pg-settings-card-head');
  head.append(make(ctx, 'h2', '', '验证码与内容防滥用'), make(ctx, 'p', 'muted', '按操作开启验证；禁用词只检查用户输入的名称、标题、描述和标签。'));
  section.append(head);
  container.replaceChildren(section);
  const active = () => current(ctx, section, actor, version) && ctx.state.user?.role === 'admin';
  const errors = make(ctx, 'p', 'error-box'); errors.hidden = true; errors.setAttribute('role', 'alert'); section.append(errors);
  let settings;
  try { const response = await ctx.api('/api/manage/abuse'); if (!active()) return; settings = response.abuse; }
  catch (error) { if (active()) { errors.textContent = error?.message || '无法读取防滥用设置。'; errors.hidden = false; } return; }
  const form = make(ctx, 'form'); form.id = 'abuse-settings-form';
  const checkbox = (name, text, checked = false) => {
    const row = make(ctx, 'label', 'check-option'); const input = make(ctx, 'input'); input.type = 'checkbox'; input.name = name; input.checked = checked;
    row.append(input, document.createTextNode(' ' + text)); form.append(row); return input;
  };
  const configured = settings?.captcha_configured === true;
  const enable = checkbox('captcha_enabled', '启用验证码', settings?.captcha_enabled === true); enable.disabled = !configured && !enable.checked;
  enable.addEventListener('change', () => { if (!configured) { enable.checked = false; enable.disabled = true; } });
  form.append(make(ctx, 'p', 'muted form-hint', configured ? '已配置 ' + (PROVIDER_NAMES[settings?.provider] || '验证码服务') + '。' : settings?.captcha_enabled ? '验证码密钥尚未配置。现有验证要求仍生效；可明确取消勾选并保存以停用。' : '验证码密钥尚未配置，暂不能启用。'));
  const choices = make(ctx, 'fieldset', 'field'); choices.append(make(ctx, 'legend', '', '需要验证的操作'));
  const actions = [];
  for (const action of ACTIONS) {
    const label = make(ctx, 'label', 'check-option'); const input = make(ctx, 'input'); input.type = 'checkbox'; input.name = 'captcha_actions'; input.value = action;
    input.checked = Array.isArray(settings?.captcha_actions) && settings.captcha_actions.includes(action);
    label.append(input, document.createTextNode(' ' + ACTION_NAMES[action])); choices.append(label); actions.push(input);
  }
  form.append(choices);
  const exempt = checkbox('captcha_bearer_exempt', '有效 API 密钥上传免交互验证码', settings?.captcha_bearer_exempt !== false);
  form.append(make(ctx, 'p', 'muted form-hint', '该选项不免除内容禁用词检查，也不改变图片或相册权限。'));
  const wordsEnabled = checkbox('forbidden_words_enabled', '启用禁用词检查', settings?.forbidden_words_enabled === true);
  const wordsWrap = make(ctx, 'div', 'field'); const wordsLabel = make(ctx, 'label', '', '禁用词（每行一个，最多100项）'); wordsLabel.htmlFor = 'abuse-forbidden-words';
  const words = make(ctx, 'textarea'); words.id = 'abuse-forbidden-words'; words.name = 'forbidden_words'; words.rows = 8; words.maxLength = 6600;
  words.value = Array.isArray(settings?.forbidden_words) ? settings.forbidden_words.filter(value => typeof value === 'string').join('\n') : '';
  wordsWrap.append(wordsLabel, words, make(ctx, 'small', 'muted', '按普通文本匹配，不执行正则表达式。')); form.append(wordsWrap);
  const submit = make(ctx, 'button', 'button primary', '保存防滥用设置'); submit.type = 'submit';
  const notice = make(ctx, 'p', 'muted'); notice.setAttribute('role', 'status'); form.append(notice, submit); section.append(form);
  const dirtyBar = ctx.attachDirtyBar?.(form, {
    label: '保存防滥用设置',
    cleanText: '防滥用设置已保存。',
    existingSubmit: submit,
  });
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (!active() || submit.disabled) return;
    errors.hidden = true; notice.textContent = '';
    try {
      const list = words.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
      if (list.length > 100 || list.some(value => [...value].length > 64 || /[\x00-\x1f\x7f]/.test(value))) throw new Error('禁用词最多100项，每项不超过64个字符，且不能包含控制字符。');
      const selected = actions.filter(input => input.checked).map(input => input.value);
      if (enable.checked && !selected.length) throw new Error('请至少选择一种需要验证的操作。');
      submit.disabled = true; dirtyBar?.setBusy(true);
      const response = await ctx.api('/api/manage/abuse', { method: 'PATCH', body: { captcha_enabled: enable.checked, captcha_actions: selected,
        captcha_bearer_exempt: exempt.checked, forbidden_words_enabled: wordsEnabled.checked, forbidden_words: list } });
      if (!active()) return;
      if (typeof ctx.refreshSite === 'function') await ctx.refreshSite(); else if (ctx.state.site && response.abuse) ctx.state.site.abuse = response.abuse;
      if (!active()) return; notice.textContent = '防滥用设置已保存。'; dirtyBar?.markClean(true); ctx.notify?.('防滥用设置已保存。');
    } catch (error) { if (active()) { errors.textContent = error?.message || '无法保存防滥用设置。'; errors.hidden = false; } }
    finally { if (active()) { submit.disabled = false; dirtyBar?.setBusy(false); dirtyBar?.refresh(); } }
  });
}
