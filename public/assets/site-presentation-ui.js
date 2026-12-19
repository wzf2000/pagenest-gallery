// Display choices and page-category counts. No third-party code is executed.
const BANNER_TAGS = new Set(['P', 'BR', 'H2', 'H3', 'H4', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'CODE', 'STRONG', 'EM', 'A']);
const PROVIDERS = new Set(['none', 'plausible', 'umami']);
const ENDPOINTS = { plausible: 'https://plausible.io/api/event', umami: 'https://gateway.umami.is/api/send' };
const ACCENT_PRESETS = [
  { id: 'forest', label: '森林松针', hex: '#2f6f4e' },
  { id: 'terracotta', label: '暖陶土红', hex: '#b85a3a' },
  { id: 'slate', label: '深岩板灰', hex: '#3b556e' },
  { id: 'olive', label: '苔藓橄榄', hex: '#5a6b3f' },
  { id: 'plum', label: '墨李紫', hex: '#6b4c7a' },
];
const ACCENT_HEX_MAP = new Map(ACCENT_PRESETS.map((p) => [p.id, p.hex]));

function relativeLuminance(hex) {
  const ch = (start) => {
    const s = parseInt(hex.slice(start, start + 2), 16) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
}

function contrastWithWhite(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return 0;
  const lum = relativeLuminance(hex.toLowerCase());
  return 1.05 / (lum + 0.05);
}

function node(ctx, tag, className = '', text) {
  if (ctx.el) return ctx.el(tag, className, text);
  const element = document.createElement(tag); element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function safeLink(value) {
  if (typeof value !== 'string' || !value || value.length > 2048 || value.trim() !== value || /[\u0000-\u0020\u007f\\]/.test(value)) return null;
  let decoded; try { decoded = decodeURIComponent(value); } catch { return null; }
  if (/[\u0000-\u001f\u007f\\]/.test(decoded) || decoded.startsWith('//')) return null;
  if (value.startsWith('#')) return /^#[A-Za-z0-9_:%.-]+$/.test(value) ? value : null;
  if (/^mailto:/i.test(value)) return /^mailto:[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+$/.test(value) ? value : null;
  try {
    const url = new URL(value, location.origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return value.startsWith('/') || /^https?:\/\//i.test(value) ? value : null;
  } catch { return null; }
}

function safeBanner(html) {
  const result = document.createDocumentFragment();
  if (typeof html !== 'string' || html.length > 200000) return result;
  const template = document.createElement('template'); template.innerHTML = html;
  let budget = 20000;
  const copy = (source, target, depth) => {
    if (--budget < 0 || depth > 24) return;
    if (source.nodeType === Node.TEXT_NODE) { target.append(document.createTextNode(source.nodeValue || '')); return; }
    if (source.nodeType !== Node.ELEMENT_NODE || !BANNER_TAGS.has(source.tagName)) return;
    const element = document.createElement(source.tagName.toLowerCase());
    if (source.tagName === 'A') {
      const href = safeLink(source.getAttribute('href'));
      if (href === null) { for (const child of source.childNodes) copy(child, target, depth + 1); return; }
      element.href = href; element.rel = 'nofollow noopener noreferrer';
    }
    for (const child of source.childNodes) copy(child, element, depth + 1);
    target.append(element);
  };
  for (const child of template.content.childNodes) copy(child, result, 0);
  return result;
}

function analyticEndpoint(settings) {
  if (!settings || settings.enabled !== true || !PROVIDERS.has(settings.provider) || settings.provider === 'none') return null;
  try {
    if (settings.endpoint !== ENDPOINTS[settings.provider]) return null;
    const url = new URL(settings.endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.port && url.port !== '443'
        || !/^[a-z0-9](?:[a-z0-9.-]*\.)[a-z]{2,63}$/i.test(url.hostname)
        || /(?:^|\.)(?:localhost|local|internal|invalid|test)$/i.test(url.hostname)
        || (settings.provider === 'plausible' ? url.pathname !== '/api/event' : url.pathname !== '/api/send')) return null;
    if (settings.provider === 'plausible' && !/^[a-z0-9](?:[a-z0-9.-]*\.)[a-z]{2,63}$/i.test(settings.domain || '')) return null;
    if (settings.provider === 'umami' && !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(settings.site_id || '')) return null;
    return url.href;
  } catch { return null; }
}

/** Collapse identifiers and reject account/security/management or unknown routes. */
function anonymousRoute(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u0020\u007f\\]/.test(value)) return null;
  let path;
  try { const url = new URL(value, location.origin); if (url.origin !== location.origin || url.username || url.password) return null; path = url.pathname.replace(/\/$/, '') || '/'; }
  catch { return null; }
  if (path === '/' || /^\/(?:explore(?:\/(?:recent|albums|tags|categories))?|upload|plugin|api-v1)$/.test(path)) return path;
  if (/^\/search\/(?:images|albums|users)$/.test(path)) return path;
  if (/^\/image\/[a-f0-9]{20}(?:\/[^/]+)?$/i.test(path)) return '/image';
  if (/^\/album\/[a-f0-9]{20}(?:\/[^/]+)?$/i.test(path)) return '/album';
  if (/^\/user\/[A-Za-z0-9_-]{3,32}(?:\/albums)?$/.test(path)) return '/profile';
  if (/^\/(?:tag|category)\/[a-f0-9]{20}$/i.test(path)) return path.startsWith('/tag/') ? '/tag' : '/category';
  if (/^\/page\/[a-z0-9-]{1,80}$/.test(path)) return '/page';
  return null;
}

export function mountSiteDisplay(ctx, { top = null, bottom = null, notice = null } = {}) {
  let display = null, destroyed = false, stopped = false, locallyRevoked = false, lastPage = null, signature = '', busy = false;
  let preferencesOpen = false, choiceError = '';
  const running = new Map(), owned = [];
  if (!notice) { notice = node(ctx, 'div', 'site-cookie-choice'); notice.dataset.cookieChoices = ''; document.body.append(notice); owned.push(notice); }
  const stop = () => { stopped = true; lastPage = null; for (const [controller, timer] of running) { clearTimeout(timer); controller.abort(); } running.clear(); };
  const trackingAllowed = () => !destroyed && !stopped && !locallyRevoked && display?.cookie_notice?.analytics_accepted === true
    && display?.cookie_notice?.choice === 'analytics' && display?.analytics?.enabled === true
    && navigator.doNotTrack !== '1' && navigator.globalPrivacyControl !== true && analyticEndpoint(display.analytics) !== null;
  const refresh = (value = ctx.state?.site?.display) => {
    if (destroyed) return;
    display = value && typeof value === 'object' ? value : null;
    const nextSignature = JSON.stringify([display?.cookie_notice?.version, display?.analytics?.provider, display?.analytics?.endpoint, display?.analytics?.site_id, display?.analytics?.domain]);
    if (nextSignature !== signature) { stop(); signature = nextSignature; }
    if (locallyRevoked || display?.cookie_notice?.analytics_accepted !== true) stop(); else stopped = false;
    for (const [element, html] of [[top, display?.banners?.top_html], [bottom, display?.banners?.bottom_html]]) {
      if (!element) continue; element.replaceChildren(safeBanner(html)); element.hidden = !element.childNodes.length;
    }
    renderChoice();
  };
  const trackPage = (value = location.pathname) => {
    if (!trackingAllowed() || running.size >= 2) return false;
    const route = anonymousRoute(value); if (route === null || route === lastPage) return false;
    const endpoint = analyticEndpoint(display.analytics); if (endpoint === null) return false;
    const settings = display.analytics;
    const language = /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/i.test(navigator.language || '') ? navigator.language.slice(0, 32) : '';
    const payload = settings.provider === 'plausible'
      ? { name: 'pageview', domain: settings.domain, url: location.origin + route }
      : { type: 'event', payload: { website: settings.site_id, hostname: location.hostname, url: route, screen: '', language } };
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 8000);
    running.set(controller, timer); lastPage = route;
    const requestSignature = signature;
    Promise.resolve().then(() => {
      if (!trackingAllowed() || controller.signal.aborted || signature !== requestSignature) return;
      return fetch(endpoint, { method: 'POST', headers: { 'Content-Type': settings.provider === 'plausible' ? 'text/plain' : 'application/json' }, body: JSON.stringify(payload),
        credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', mode: 'cors', keepalive: false, signal: controller.signal });
    }).catch(() => {}).finally(() => { clearTimeout(timer); running.delete(controller); });
    return true;
  };
  async function change(analytics, clear = false) {
    if (destroyed || busy) return;
    if (!analytics || clear) locallyRevoked = true;
    stop(); busy = true; choiceError = ''; renderChoice();
    let focus = null;
    try {
      const response = await ctx.api('/api/cookie-consent', clear ? { method: 'DELETE', body: {} }
        : { method: 'POST', body: { analytics, version: display?.cookie_notice?.version } });
      if (destroyed) return;
      preferencesOpen = false;
      if (typeof ctx.refreshSite === 'function') await ctx.refreshSite();
      if (destroyed) return;
      if (analytics && !clear) locallyRevoked = false;
      refresh(ctx.state?.site?.display || response.display);
      focus = clear ? 'cookie-necessary' : 'cookie-settings';
      if (analytics && !clear) trackPage(typeof ctx.canonicalPath === 'function' ? ctx.canonicalPath(location.pathname) : location.pathname);
    } catch (error) {
      if (destroyed) return;
      // A failed withdrawal or save must remain stopped across later refreshes.
      locallyRevoked = true; stop(); preferencesOpen = true;
      choiceError = (error?.message || 'Cookie 选择未能保存') + '；本页统计已暂停，可重新选择。'; focus = 'cookie-choice-error';
    } finally { busy = false; if (!destroyed) renderChoice(focus); }
  }
  function renderChoice(preferredFocus = null) {
    if (!notice || destroyed) return;
    const priorFocus = notice.contains(document.activeElement) ? document.activeElement.id : null;
    notice.replaceChildren(); const setting = display?.cookie_notice; notice.hidden = !setting?.enabled;
    if (!setting?.enabled) return;
    const label = setting.choice === 'analytics' ? '当前选择：必要 Cookie 与页面统计。'
      : setting.choice === 'necessary' ? '当前选择：仅必要 Cookie，未启用统计。' : '必要 Cookie 用于登录与安全；页面统计由你选择是否启用。';
    const button = (parent, text, id, action, className = 'button secondary small') => {
      const element = node(ctx, 'button', className, text); element.type = 'button'; element.id = id; element.disabled = busy; element.addEventListener('click', action); parent.append(element); return element;
    };
    if (['necessary', 'analytics'].includes(setting.choice) && !preferencesOpen) {
      const summary = node(ctx, 'section', 'cookie-choice-summary'); summary.setAttribute('aria-label', 'Cookie 使用选择');
      const status = node(ctx, 'span', 'muted', label); status.dataset.cookieStatus = ''; summary.append(status);
      button(summary, 'Cookie 设置', 'cookie-settings', () => { preferencesOpen = true; renderChoice('cookie-necessary'); }); notice.append(summary);
    } else {
      const panel = node(ctx, 'section', 'content-width settings-content cookie-choice-panel'); panel.dataset.cookiePanel = ''; panel.id = 'cookie-choice-details';
      panel.setAttribute('aria-label', setting.title || 'Cookie 使用选择'); panel.setAttribute('role', 'region');
      panel.append(node(ctx, 'h2', '', setting.title || 'Cookie 使用选择'), node(ctx, 'p', '', setting.text || '本站需要会话 Cookie 以保存登录和安全设置。'));
      const status = node(ctx, 'p', 'muted', busy ? '正在保存 Cookie 选择…' : label); status.dataset.cookieStatus = ''; status.setAttribute('role', 'status'); panel.append(status);
      const actions = node(ctx, 'div', 'dialog-actions');
      button(actions, '仅必要 Cookie', 'cookie-necessary', () => change(false));
      if (display?.analytics?.enabled === true) button(actions, '允许页面统计', 'cookie-analytics', () => change(true), 'button primary small');
      if (['necessary', 'analytics'].includes(setting.choice)) {
        button(actions, '清除选择', 'cookie-clear', () => change(false, true), 'button ghost small');
        button(actions, '收起设置', 'cookie-collapse', () => { preferencesOpen = false; renderChoice('cookie-settings'); }, 'button ghost small');
      }
      panel.append(actions, node(ctx, 'small', 'muted', '统计只记录页面类型，不发送账号、图片标识、搜索词或链接令牌；统计服务仍会接收浏览器的网络请求信息；浏览器隐私偏好同样生效。')); notice.append(panel);
    }
    if (choiceError) { const error = node(ctx, 'p', 'error-box cookie-choice-error', choiceError); error.id = 'cookie-choice-error'; error.setAttribute('role', 'alert'); error.tabIndex = -1; notice.append(error); }
    const wanted = preferredFocus || priorFocus;
    if (wanted) { const target = notice.querySelector('#' + wanted); if (target && !target.disabled) target.focus({ preventScroll: true }); }
  }
  refresh();
  return { refresh, trackPage, revoke: () => change(false, true), destroy() { if (destroyed) return; stop(); destroyed = true; for (const element of owned) element.remove(); } };
}

function textField(ctx, form, name, label, value, multiline = false, maximum = 3000) {
  const row = node(ctx, 'div', 'field'); const caption = node(ctx, 'label', '', label); const input = node(ctx, multiline ? 'textarea' : 'input');
  input.id = 'display-' + name; input.name = name; input.value = typeof value === 'string' ? value : ''; input.maxLength = maximum;
  if (multiline) input.rows = 4;
  caption.htmlFor = input.id; row.append(caption, input); form.append(row); return input;
}

function checkbox(ctx, form, name, label, value) {
  const row = node(ctx, 'label', 'check-option'); const input = node(ctx, 'input'); input.id = 'display-' + name; input.name = name; input.type = 'checkbox'; input.checked = value === true;
  row.append(input, document.createTextNode(' ' + label)); form.append(row); return input;
}

export async function renderDisplayAdmin(ctx, root, version = ctx.state.routeVersion) {
  const actor = ctx.state.user?.id;
  const active = () => root.isConnected && ctx.state.routeVersion === version && ctx.state.user?.id === actor && ctx.state.user?.role === 'admin';
  const section = node(ctx, 'section', 'pg-settings-card settings-content'); section.dataset.siteDisplayAdmin = '';
  const head = node(ctx, 'div', 'pg-settings-card-head');
  head.append(node(ctx, 'h2', '', '横幅、Cookie 与页面统计'), node(ctx, 'p', 'muted', '配置顶部/底部横幅、Cookie 使用选择以及隐私优先的匿名事件统计。'));
  section.append(head); root.replaceChildren(section);
  if (!actor || ctx.state.user?.role !== 'admin' || ctx.state.features?.management === false) { section.append(node(ctx, 'p', 'error-box', '需要管理员登录。')); return; }
  const errorBox = node(ctx, 'p', 'error-box'); errorBox.hidden = true; errorBox.setAttribute('role', 'alert'); section.append(errorBox);
  const loading = node(ctx, 'p', 'muted', '正在读取站点展示设置…'); section.append(loading);
  try {
    const result = await ctx.api('/api/manage/presentation', { signal: ctx.state.routeController?.signal }); if (!active()) return;
    loading.remove(); const settings = result.settings || {}; const form = node(ctx, 'form', 'account-settings-form'); form.id = 'site-display-form'; section.append(form);
    const t = typeof ctx.t === 'function' ? ctx.t : (s) => s;

    // Brand Accent Theme Customizer
    const accentBlock = node(ctx, 'section', 'pg-accent-section');
    accentBlock.id = 'accent-theme-section';
    accentBlock.append(
      node(ctx, 'h2', '', t('品牌主色（Accent Theme）')),
      node(ctx, 'p', 'muted form-hint', t('为站点按钮、链接与激活态选择克制的编辑感主色，自定义色值需满足与白字 WCAG AA 对比度（≥ 4.5:1）。'))
    );
    const accentHidden = document.createElement('input');
    accentHidden.type = 'hidden';
    accentHidden.id = 'display-theme_accent';
    accentHidden.name = 'theme_accent';
    accentHidden.value = typeof settings.theme_accent === 'string' && settings.theme_accent ? settings.theme_accent : 'forest';

    const swatchRow = node(ctx, 'div', 'pg-accent-swatches');
    swatchRow.setAttribute('role', 'radiogroup');
    swatchRow.setAttribute('aria-label', t('预设品牌主色'));
    const swatchButtons = [];
    for (const preset of ACCENT_PRESETS) {
      const btn = node(ctx, 'button', `pg-accent-swatch is-${preset.id}`);
      btn.type = 'button';
      btn.dataset.accentPreset = preset.id;
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', String(accentHidden.value === preset.id));
      const dot = node(ctx, 'span', `pg-accent-swatch-dot is-${preset.id}`);
      const copy = node(ctx, 'span', 'pg-accent-swatch-copy');
      copy.append(node(ctx, 'strong', '', t(preset.label)), node(ctx, 'small', 'pg-mono', preset.hex.toUpperCase()));
      btn.append(dot, copy);
      swatchButtons.push(btn);
      swatchRow.append(btn);
    }

    const customRow = node(ctx, 'div', 'pg-accent-custom-row');
    const customLabel = node(ctx, 'label', '', t('自定义主色 Hex'));
    const customInput = document.createElement('input');
    customInput.type = 'text';
    customInput.id = 'display-accent-custom';
    customInput.className = 'pg-mono';
    customInput.maxLength = 7;
    customInput.placeholder = '#8B3A2B';
    customInput.value = ACCENT_HEX_MAP.has(accentHidden.value) ? '' : accentHidden.value.toUpperCase();
    customLabel.htmlFor = customInput.id;
    const customDot = node(ctx, 'span', 'pg-accent-live-dot');
    customDot.setAttribute('aria-hidden', 'true');
    const contrastBadge = node(ctx, 'span', 'badge pg-accent-contrast-badge');
    contrastBadge.id = 'display-accent-contrast';
    const previewBtn = node(ctx, 'span', 'pg-accent-preview-pill', t('按钮预览'));
    previewBtn.id = 'display-accent-preview';
    const resetAccentBtn = node(ctx, 'button', 'button ghost small', t('恢复默认'));
    resetAccentBtn.type = 'button';
    resetAccentBtn.id = 'display-accent-reset';
    customRow.append(customLabel, customDot, customInput, contrastBadge, previewBtn, resetAccentBtn);

    const syncAccentUi = () => {
      const val = String(accentHidden.value || 'forest').trim().toLowerCase();
      const hex = ACCENT_HEX_MAP.get(val) || (/^#[0-9a-f]{6}$/.test(val) ? val : '#2f6f4e');
      for (const btn of swatchButtons) {
        const selected = btn.dataset.accentPreset === val;
        btn.classList.toggle('is-selected', selected);
        btn.setAttribute('aria-checked', String(selected));
      }
      customDot.style.backgroundColor = hex;
      previewBtn.style.backgroundColor = hex;
      previewBtn.style.color = '#FFFFFF';
      const ratio = contrastWithWhite(hex);
      const pass = ratio >= 4.5;
      contrastBadge.textContent = `${t('对比度')} ${ratio.toFixed(2)}:1 · ${pass ? 'AA ✓' : t('不足 4.5:1')}`;
      contrastBadge.classList.toggle('is-pass', pass);
      contrastBadge.classList.toggle('is-fail', !pass);
    };

    const setAccentValue = (nextValue) => {
      accentHidden.value = nextValue;
      accentHidden.dispatchEvent(new Event('change', { bubbles: true }));
      syncAccentUi();
    };

    for (const btn of swatchButtons) {
      btn.addEventListener('click', () => {
        customInput.value = '';
        setAccentValue(btn.dataset.accentPreset);
      });
    }
    customInput.addEventListener('input', () => {
      const raw = customInput.value.trim().toLowerCase();
      if (/^#[0-9a-f]{6}$/.test(raw)) {
        setAccentValue(raw);
      } else if (raw === '') {
        setAccentValue('forest');
      } else {
        accentHidden.value = raw;
        const ratio = contrastWithWhite(raw);
        contrastBadge.textContent = `${t('格式需为 #RRGGBB')}${ratio ? ` · ${ratio.toFixed(2)}:1` : ''}`;
        contrastBadge.classList.remove('is-pass');
        contrastBadge.classList.add('is-fail');
      }
    });
    resetAccentBtn.addEventListener('click', () => {
      customInput.value = '';
      setAccentValue('forest');
    });

    accentBlock.append(accentHidden, swatchRow, customRow);
    form.append(accentBlock);
    syncAccentUi();

    form.append(node(ctx, 'h2', '', '站点横幅'), node(ctx, 'p', 'muted form-hint', '支持安全 Markdown；原始 HTML 只显示为文本，不执行脚本。'));
    const fields = {
      theme_accent: accentHidden,
      top_banner: textField(ctx, form, 'top_banner', '顶部横幅', settings.top_banner, true, 4000),
      bottom_banner: textField(ctx, form, 'bottom_banner', '底部横幅', settings.bottom_banner, true, 4000),
      cookie_notice_enabled: checkbox(ctx, form, 'cookie_notice_enabled', '显示 Cookie 说明和选择', settings.cookie_notice_enabled),
      cookie_title: textField(ctx, form, 'cookie_title', 'Cookie 提示标题', settings.cookie_title, false, 120),
      cookie_text: textField(ctx, form, 'cookie_text', 'Cookie 使用说明', settings.cookie_text, true, 2000),
      analytics_enabled: checkbox(ctx, form, 'analytics_enabled', '允许访问者选择启用页面统计', settings.analytics_enabled),
    };
    const providerRow = node(ctx, 'div', 'field'); const providerLabel = node(ctx, 'label', '', '统计提供商'); const provider = node(ctx, 'select'); provider.id = 'display-analytics_provider'; provider.name = 'analytics_provider'; providerLabel.htmlFor = provider.id;
    for (const [value, label] of [['none', '关闭'], ['plausible', 'Plausible Events API'], ['umami', 'Umami Events API']]) { const option = node(ctx, 'option', '', label); option.value = value; provider.append(option); }
    provider.value = PROVIDERS.has(settings.analytics_provider) ? settings.analytics_provider : 'none'; providerRow.append(providerLabel, provider); form.append(providerRow); fields.analytics_provider = provider;
    fields.analytics_endpoint = textField(ctx, form, 'analytics_endpoint', 'HTTPS 事件地址', settings.analytics_endpoint, false, 2048);
    fields.analytics_endpoint.placeholder = 'https://plausible.io/api/event';
    fields.analytics_endpoint.readOnly = true;
    const chooseProvider = () => {
      fields.analytics_endpoint.value = ENDPOINTS[provider.value] || '';
      const plausible = provider.value === 'plausible', umami = provider.value === 'umami';
      for (const [field, relevant] of [[fields.analytics_domain, plausible], [fields.analytics_site_id, umami]]) {
        field.closest('.field').hidden = !relevant; field.disabled = !relevant; field.required = relevant && fields.analytics_enabled.checked;
      }
      fields.analytics_endpoint.closest('.field').hidden = !plausible && !umami;
      fields.analytics_endpoint.disabled = !plausible && !umami;
      fields.analytics_enabled.disabled = !plausible && !umami;
      if (!plausible && !umami) fields.analytics_enabled.checked = false;
    };
    provider.addEventListener('change', chooseProvider);
    fields.analytics_domain = textField(ctx, form, 'analytics_domain', 'Plausible 站点域名', settings.analytics_domain, false, 253);
    fields.analytics_site_id = textField(ctx, form, 'analytics_site_id', 'Umami Website ID', settings.analytics_site_id, false, 64);
    fields.analytics_enabled.addEventListener('change', chooseProvider); chooseProvider();
    form.append(node(ctx, 'p', 'muted form-hint', '统计默认关闭，只有明确同意后才发送匿名页面类型。仅接入所列服务商的官方事件 API，不加载第三方脚本；用户撤销后立即停止。修改提供商或说明后，访问者需要重新选择。'));
    const save = node(ctx, 'button', 'button primary', '保存展示设置'); save.type = 'submit'; const status = node(ctx, 'p', 'muted'); status.setAttribute('role', 'status'); form.append(status, save);
    let dirtyBar = null;
    const applyDisplayValues = (source) => {
      for (const [name, field] of Object.entries(fields)) {
        if (source?.[name] === undefined) continue;
        if (field.type === 'checkbox') field.checked = Boolean(source[name]);
        else field.value = typeof source[name] === 'string' ? source[name] : '';
      }
      if (source?.analytics_provider) provider.value = PROVIDERS.has(source.analytics_provider) ? source.analytics_provider : 'none';
      if (source?.theme_accent) {
        accentHidden.value = source.theme_accent;
        customInput.value = ACCENT_HEX_MAP.has(source.theme_accent) ? '' : String(source.theme_accent).toUpperCase();
        syncAccentUi();
      }
      chooseProvider();
    };
    dirtyBar = ctx.attachDirtyBar?.(form, {
      label: '保存展示设置',
      cleanText: '展示设置已保存；统计仍需要访问者明确选择。',
      existingSubmit: save,
      getSnapshot: () => JSON.stringify([fields.theme_accent.value, fields.top_banner.value, fields.bottom_banner.value, fields.cookie_notice_enabled.checked, fields.cookie_title.value, fields.cookie_text.value, fields.analytics_enabled.checked, provider.value, fields.analytics_domain.value, fields.analytics_site_id.value]),
      onRevert: () => { applyDisplayValues(settings); dirtyBar?.markClean(); },
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault(); if (!active() || form.dataset.busy === '1' || !form.reportValidity()) return;
      errorBox.hidden = true; status.textContent = ''; const payload = {};
      for (const [name, field] of Object.entries(fields)) payload[name] = field.type === 'checkbox' ? field.checked : field.value;
      payload.analytics_domain = provider.value === 'plausible' ? fields.analytics_domain.value : '';
      payload.analytics_site_id = provider.value === 'umami' ? fields.analytics_site_id.value : '';
      const controls = [...form.querySelectorAll('input,textarea,select,button')]; form.dataset.busy = '1'; for (const control of controls) control.disabled = true;
      dirtyBar?.setBusy(true);
      try {
        const saved = await ctx.api('/api/manage/presentation', { method: 'PATCH', body: payload }); if (!active()) return;
        for (const [name, field] of Object.entries(fields)) if (saved.settings?.[name] !== undefined) { if (name === 'analytics_domain' && provider.value !== 'plausible' || name === 'analytics_site_id' && provider.value !== 'umami') continue; if (field.type === 'checkbox') field.checked = saved.settings[name]; else field.value = saved.settings[name]; }
        if (saved.settings) Object.assign(settings, saved.settings);
        if (typeof ctx.refreshSite === 'function') await ctx.refreshSite(); if (!active()) return;
        status.textContent = '展示设置已保存；统计仍需要访问者明确选择。'; dirtyBar?.markClean(true); ctx.notify?.('站点展示设置已保存');
      } catch (error) { if (active() && error?.name !== 'AbortError') { errorBox.textContent = error?.message || '设置未能保存。'; errorBox.hidden = false; } }
      finally { delete form.dataset.busy; for (const control of controls) control.disabled = false; if (active()) { chooseProvider(); dirtyBar?.setBusy(false); dirtyBar?.refresh(); } }
    });
  } catch (error) { loading.remove(); if (active() && error?.name !== 'AbortError') { errorBox.textContent = error?.message || '展示设置暂不可用。'; errorBox.hidden = false; } }
}
