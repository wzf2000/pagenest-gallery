// Browser account connections and authenticator settings. No provider secrets enter this module.
import { renderPasskeysCard } from './ui/passkeys-ui.js';

function active(ctx, body, version, actor = ctx.state.user?.id) {
  return body.isConnected && version === ctx.state.routeVersion && actor === ctx.state.user?.id;
}
function field(ctx, form, labelText, name, { type = 'text', required = true, autocomplete = '', maxLength = 1024 } = {}) {
  const row = ctx.el('div', 'field'); const label = ctx.el('label', '', labelText); const input = ctx.el('input');
  input.id = `${form.id}-${name}`; label.htmlFor = input.id; input.name = name; input.type = type; input.required = required; input.maxLength = maxLength;
  if (autocomplete) input.autocomplete = autocomplete;
  row.append(label, input); form.append(row); return input;
}
function formFrame(ctx, id, className = '') {
  const form = ctx.el('form', `account-settings-form ${className}`); form.id = id; return form;
}
function errorBox(ctx, root) { const box = ctx.el('div', 'error-box'); box.dataset.error = ''; box.hidden = true; box.setAttribute('role', 'alert'); root.append(box); return box; }
function submit(ctx, form, text, id) { const button = ctx.el('button', 'button primary', text); button.type = 'submit'; if (id) button.id = id; form.append(button); return button; }
function sessionResult(ctx, result) { if (result.csrf) ctx.state.csrf = result.csrf; if (result.user) ctx.state.user = result.user; ctx.updateAccount(); }
async function github(ctx, mode) {
  const result = await ctx.api('/api/auth/github/start', { method: 'POST', body: { mode, next: '/settings/connections' } });
  if (ctx.redirectGitHub) { ctx.redirectGitHub(result.url); return; }
  const url = new URL(result.url); if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.pathname !== '/login/oauth/authorize') throw new Error('GitHub 授权地址无效');
  location.assign(url.href);
}
async function oidcStart(ctx, mode) {
  const result = await ctx.api('/api/auth/oidc/start', { method: 'POST', body: { mode, next: '/settings/connections' } });
  const url = new URL(result.url, location.origin);
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('OIDC 授权地址无效');
  location.assign(url.href);
}
function showRecovery(ctx, container, codes) {
  const section = ctx.el('section', 'pg-settings-card security-section recovery-codes'); section.id = 'two-factor-recovery-codes';
  section.append(ctx.el('h3', '', '保存恢复码'), ctx.el('p', 'muted', '恢复码仅显示这一次，每个只能使用一次。请保存到安全的位置。'));
  for (const code of codes) section.append(ctx.el('code', '', code));
  section.append(ctx.makeButton('复制全部恢复码', 'secondary', () => ctx.copyText(codes.join('\n')))); container.append(section);
}
export async function renderConnections(ctx, body, version) {
  const actor = ctx.state.user?.id; body.replaceChildren(ctx.el('div', 'loading', '正在读取关联账号…'));
  const connections = await ctx.api('/api/account/connections', { signal: ctx.state.routeController?.signal });
  if (!active(ctx, body, version, actor)) return;
  body.replaceChildren(); const section = ctx.el('section', 'pg-settings-card connections-card account-settings-form'); section.id = 'github-connection';
  section.append(ctx.el('h2', '', 'GitHub 登录'));
  const info = connections.github || {}; const status = ctx.el('p', 'connection-status'); status.id = 'github-connection-status';
  status.textContent = info.connected ? `已关联 GitHub：${info.login}` : !info.enabled ? 'GitHub 登录当前未启用。' : !info.configured ? 'GitHub 登录尚未配置，请联系站点管理员。' : '尚未关联 GitHub。'; section.append(status);
  const failure = errorBox(ctx, section);
  const queryError = new URLSearchParams(location.search).get('oauth_error');
  if (queryError) { failure.hidden = false; failure.textContent = ctx.oauthErrorMessage ? ctx.oauthErrorMessage(queryError) : 'GitHub 授权未完成，请重新尝试。'; }
  if (info.enabled && info.configured) {
    const actions = ctx.el('div', 'connection-actions'); const link = ctx.makeButton(info.connected ? '重新验证 GitHub' : '关联 GitHub', 'primary', async () => {
      link.disabled = true; failure.hidden = true;
      try { await github(ctx, info.connected ? 'reauth' : 'link'); } catch (error) { if (section.isConnected) { failure.textContent = error.message; failure.hidden = false; link.disabled = false; } }
    }); link.id = info.connected ? 'github-reauth' : 'github-connect'; actions.append(link); section.append(actions);
  }
  body.append(section);
  const oidcInfo = connections.oidc || {};
  if (oidcInfo.enabled && oidcInfo.configured) {
    const oidcName = oidcInfo.name || 'SSO';
    const oidcCard = ctx.el('section', 'pg-settings-card connections-card account-settings-form'); oidcCard.id = 'oidc-connection';
    oidcCard.append(ctx.el('h2', '', `${oidcName} 登录`));
    const oidcStatus = ctx.el('p', 'connection-status'); oidcStatus.id = 'oidc-connection-status';
    oidcStatus.textContent = oidcInfo.connected ? `已关联 ${oidcName}：${oidcInfo.login}` : `尚未关联 ${oidcName}。`;
    oidcCard.append(oidcStatus);
    const oidcError = errorBox(ctx, oidcCard);
    if (!oidcInfo.connected) {
      const actions = ctx.el('div', 'connection-actions');
      const connectBtn = ctx.makeButton(`关联 ${oidcName}`, 'primary', async () => {
        connectBtn.disabled = true; oidcError.hidden = true;
        try { await oidcStart(ctx, 'link'); } catch (error) { if (oidcCard.isConnected) { oidcError.textContent = error.message; oidcError.hidden = false; connectBtn.disabled = false; } }
      }); connectBtn.id = 'oidc-connect'; actions.append(connectBtn); oidcCard.append(actions);
    } else if (connections.has_password) {
      const unlinkForm = formFrame(ctx, 'oidc-disconnect-form');
      unlinkForm.append(ctx.el('h3', '', `取消 ${oidcName} 关联`), ctx.el('p', 'muted', '取消后仍可使用本站密码登录。'));
      const pw = field(ctx, unlinkForm, '当前本站密码', 'current_password', { type: 'password', autocomplete: 'current-password' });
      const uErr = errorBox(ctx, unlinkForm);
      const uBtn = submit(ctx, unlinkForm, '取消关联', 'oidc-disconnect'); uBtn.className = 'button danger';
      oidcCard.append(unlinkForm);
      unlinkForm.addEventListener('submit', async (event) => {
        event.preventDefault(); if (!unlinkForm.reportValidity() || !active(ctx, body, version, actor)) return; uErr.hidden = true; ctx.setBusy(unlinkForm, true);
        try { await ctx.api('/api/account/connections/oidc', { method: 'DELETE', body: { current_password: pw.value } }); if (!active(ctx, body, version, actor)) return; ctx.notify(`${oidcName} 关联已取消`); await renderConnections(ctx, body, version); }
        catch (caught) { if (unlinkForm.isConnected) ctx.errorArea(unlinkForm, caught); }
        finally { if (unlinkForm.isConnected) ctx.setBusy(unlinkForm, false); }
      });
    }
    body.append(oidcCard);
  }
  if (!connections.has_password) {
    const form = formFrame(ctx, 'local-password-set-form'); form.append(ctx.el('h2', '', '设置本站密码'), ctx.el('p', 'muted', '请先重新验证已关联的 GitHub 身份，再设置本站密码。设置后可使用密码登录和验证器功能。'));
    const password = field(ctx, form, '新密码', 'password', { type: 'password', autocomplete: 'new-password' }); password.minLength = 12;
    const confirm = field(ctx, form, '重复新密码', 'password_confirm', { type: 'password', autocomplete: 'new-password' }); confirm.minLength = 12;
    for (const input of [password, confirm]) input.addEventListener('input', () => confirm.setCustomValidity(''));
    const error = errorBox(ctx, form); submit(ctx, form, '设置本站密码', 'local-password-set');
    const card = ctx.el('section', 'pg-settings-card'); card.append(form); body.append(card);
    form.addEventListener('submit', async (event) => {
      event.preventDefault(); confirm.setCustomValidity(confirm.value === password.value ? '' : '两次输入的新密码不一致');
      if (!form.reportValidity() || !active(ctx, body, version, actor)) return;
      error.hidden = true; ctx.setBusy(form, true);
      try { const result = await ctx.api('/api/account/password/set', { method: 'POST', body: { password: password.value } }); if (!active(ctx, body, version, actor)) return; sessionResult(ctx, result); ctx.notify('本站密码已设置'); await renderConnections(ctx, body, version); }
      catch (caught) { if (form.isConnected) ctx.errorArea(form, caught); }
      finally { if (form.isConnected) ctx.setBusy(form, false); }
    });
  } else if (info.connected) {
    const form = formFrame(ctx, 'github-disconnect-form'); form.append(ctx.el('h3', '', '取消 GitHub 关联'), ctx.el('p', 'muted', '取消后仍可使用本站密码登录。'));
    const password = field(ctx, form, '当前本站密码', 'current_password', { type: 'password', autocomplete: 'current-password' }); const error = errorBox(ctx, form); const button = submit(ctx, form, '取消关联', 'github-disconnect'); button.className = 'button danger';
    const card = ctx.el('section', 'pg-settings-card'); card.append(form); body.append(card);
    form.addEventListener('submit', async (event) => {
      event.preventDefault(); if (!form.reportValidity() || !active(ctx, body, version, actor)) return; error.hidden = true; ctx.setBusy(form, true);
      try { await ctx.api('/api/account/connections/github', { method: 'DELETE', body: { current_password: password.value } }); if (!active(ctx, body, version, actor)) return; ctx.notify('GitHub 关联已取消'); await renderConnections(ctx, body, version); }
      catch (caught) { if (form.isConnected) ctx.errorArea(form, caught); }
      finally { if (form.isConnected) ctx.setBusy(form, false); }
    });
  }
}
export async function renderSecurity(ctx, body, version) {
  const actor = ctx.state.user?.id; body.replaceChildren(ctx.el('div', 'loading', '正在读取安全设置…'));
  const hasTwoFactor = Boolean(ctx.state.features.two_factor);
  const hasPasskeys = Boolean(ctx.state.features.passkeys);
  const [status, connections] = await Promise.all([
    hasTwoFactor ? ctx.api('/api/account/two-factor', { signal: ctx.state.routeController?.signal }) : Promise.resolve(null),
    hasTwoFactor ? ctx.api('/api/account/connections', { signal: ctx.state.routeController?.signal }) : Promise.resolve(null),
  ]);
  if (!active(ctx, body, version, actor)) return;
  body.replaceChildren();
  if (hasPasskeys) {
    await renderPasskeysCard(ctx, body, version, actor);
    if (!active(ctx, body, version, actor)) return;
  }
  if (!hasTwoFactor || !status || !connections) return;
  const section = ctx.el('section', 'pg-settings-card security-settings-form'); section.id = 'two-factor-settings'; section.dataset.enabled = String(status.enabled);
  section.append(ctx.el('h2', '', '验证器双重验证'));
  const message = ctx.el('p', 'security-status', status.enabled ? `已启用验证器；剩余 ${status.recovery_codes_remaining} 个恢复码。` : '尚未启用。启用后，密码和 GitHub 登录都需要再输入验证器代码。'); message.id = 'two-factor-status'; section.append(message); body.append(section);
  if (!connections.has_password) { section.append(ctx.el('p', 'notice', '请先设置本站密码，再配置验证器。'), ctx.routeLink('前往关联账号设置', '/settings/connections', 'button secondary')); return; }
  if (!status.enabled) {
    if (!status.available) { section.append(ctx.el('p', 'notice', '管理员当前未开放新的验证器设置。')); return; }
    const setup = formFrame(ctx, 'two-factor-setup-form', 'security-section'); setup.append(ctx.el('p', 'muted', '验证当前密码后，将得到可添加到验证器的设置密钥。'));
    const password = field(ctx, setup, '当前密码', 'current_password', { type: 'password', autocomplete: 'current-password' }); const error = errorBox(ctx, setup); submit(ctx, setup, '开始设置验证器', 'two-factor-setup'); section.append(setup);
    setup.addEventListener('submit', async (event) => {
      event.preventDefault(); if (!setup.reportValidity() || !active(ctx, body, version, actor)) return; error.hidden = true; ctx.setBusy(setup, true);
      try {
        const result = await ctx.api('/api/account/two-factor/setup', { method: 'POST', body: { current_password: password.value } }); if (!active(ctx, body, version, actor)) return;
        password.value = ''; $('#two-factor-enable-area', section)?.remove(); const area = ctx.el('section', 'security-section'); area.id = 'two-factor-enable-area';
        area.append(ctx.el('h3', '', '添加到验证器'), ctx.el('p', 'muted', '在验证器中手动添加下方密钥，或复制设置地址。确认后请保存恢复码。'));
        const secret = ctx.el('code', 'security-secret', result.secret); secret.id = 'two-factor-secret'; area.append(secret, ctx.makeButton('复制密钥', 'secondary small', () => ctx.copyText(result.secret)), ctx.makeButton('复制验证器设置地址', 'secondary small', () => ctx.copyText(result.otpauth_uri)));
        const enable = formFrame(ctx, 'two-factor-enable-form'); const code = field(ctx, enable, '验证器当前六位代码', 'code', { autocomplete: 'one-time-code', maxLength: 6 }); code.inputMode = 'numeric'; code.pattern = '[0-9]{6}';
        const enableError = errorBox(ctx, enable); submit(ctx, enable, '确认并启用', 'two-factor-enable'); area.append(enable); section.append(area); code.focus();
        enable.addEventListener('submit', async (submitted) => {
          submitted.preventDefault(); if (!enable.reportValidity() || !active(ctx, body, version, actor)) return; enableError.hidden = true; ctx.setBusy(enable, true);
          try {
            const enabled = await ctx.api('/api/account/two-factor/enable', { method: 'POST', body: { code: code.value } }); if (!active(ctx, body, version, actor)) return; sessionResult(ctx, enabled);
            try { await renderSecurity(ctx, body, version); } catch (refreshError) { if (active(ctx, body, version, actor)) body.replaceChildren(ctx.el('p', 'notice', '验证器已启用，安全状态暂时无法刷新。请先保存下方恢复码。')); }
            if (active(ctx, body, version, actor)) showRecovery(ctx, body, enabled.recovery_codes || []); ctx.notify('验证器已启用，请保存恢复码');
          } catch (caught) { if (enable.isConnected) ctx.errorArea(enable, caught); } finally { if (enable.isConnected) ctx.setBusy(enable, false); }
        });
      } catch (caught) { if (setup.isConnected) ctx.errorArea(setup, caught); } finally { if (setup.isConnected) ctx.setBusy(setup, false); }
    }); return;
  }
  const disable = formFrame(ctx, 'two-factor-disable-form', 'security-section'); disable.append(ctx.el('h3', '', '停用验证器'), ctx.el('p', 'muted', '停用会使其他浏览器中的会话退出，当前浏览器保持登录。'));
  const password = field(ctx, disable, '当前密码', 'current_password', { type: 'password', autocomplete: 'current-password' }); const code = field(ctx, disable, '验证码或一次性恢复码', 'code', { autocomplete: 'one-time-code', maxLength: 128 }); const error = errorBox(ctx, disable); const button = submit(ctx, disable, '停用验证器', 'two-factor-disable'); button.className = 'button danger'; section.append(disable);
  disable.addEventListener('submit', async (event) => {
    event.preventDefault(); if (!disable.reportValidity() || !active(ctx, body, version, actor)) return; error.hidden = true; ctx.setBusy(disable, true);
    try { const result = await ctx.api('/api/account/two-factor/disable', { method: 'POST', body: { current_password: password.value, code: code.value } }); if (!active(ctx, body, version, actor)) return; sessionResult(ctx, result); ctx.notify('验证器已停用'); await renderSecurity(ctx, body, version); }
    catch (caught) { if (disable.isConnected) ctx.errorArea(disable, caught); }
    finally { if (disable.isConnected) ctx.setBusy(disable, false); }
  });
}
export async function renderTwoFactorChallenge(ctx, view, version) {
  if (ctx.state.user) { ctx.navigate('/', { replace: true }); return; }
  const session = await ctx.api('/api/session'); if (!view.isConnected || version !== ctx.state.routeVersion) return;
  ctx.state.csrf = session.csrf; ctx.state.twoFactorPending = Boolean(session.two_factor_pending);
  if (session.user) { ctx.state.user = session.user; ctx.updateAccount(); ctx.navigate('/', { replace: true }); return; }
  if (!ctx.state.twoFactorPending) { ctx.navigate('/login', { replace: true }); return; }
  const page = ctx.el('section', 'auth-page auth-page-two-factor');
  const background = ctx.state.site?.auth_background;
  if (typeof background === 'string' && /^\/assets\/[A-Za-z0-9_./-]+\.(?:jpe?g|png|webp)$/i.test(background)) page.style.setProperty('--auth-background', `url("${background}")`);
  const card = ctx.el('div', 'auth-card auth-two-factor'); const form = formFrame(ctx, 'two-factor-challenge-form', 'auth-form two-factor-form');
  const heading = ctx.el('h1', 'auth-title', '完成双重验证'); heading.id = 'two-factor-title'; form.setAttribute('aria-labelledby', heading.id);
  card.append(heading, ctx.el('p', 'auth-subtitle', '输入验证器当前显示的六位代码，或一个尚未使用的恢复码。'));
  const code = field(ctx, form, '验证码或恢复码', 'code', { autocomplete: 'one-time-code', maxLength: 128 }); const error = errorBox(ctx, form); submit(ctx, form, '验证并登录', 'two-factor-challenge-submit'); form.append(ctx.routeLink('返回登录', '/login', 'button ghost')); card.append(form); page.append(card, ctx.el('footer', 'auth-footer', ctx.state.site.footer_text ?? 'Powered by Gallery media sharing software')); view.replaceChildren(page); code.focus();
  form.addEventListener('submit', async (event) => {
    event.preventDefault(); if (!form.reportValidity() || !form.isConnected || version !== ctx.state.routeVersion) return; error.hidden = true; ctx.setBusy(form, true);
    try { const result = await ctx.api('/api/auth/two-factor', { method: 'POST', body: { code: code.value } }); if (!form.isConnected || version !== ctx.state.routeVersion) return; sessionResult(ctx, result); ctx.state.twoFactorPending = false; ctx.notify('登录成功'); const next = typeof result.next === 'string' && result.next.startsWith('/') && !result.next.startsWith('//') && !/[\\\u0000-\u001f\u007f]/.test(result.next) ? result.next : '/'; ctx.navigate(next, { replace: true }); }
    catch (caught) { if (form.isConnected) ctx.errorArea(form, caught); }
    finally { if (form.isConnected) ctx.setBusy(form, false); }
  });
}
function $(selector, root) { return root.querySelector(selector); }
