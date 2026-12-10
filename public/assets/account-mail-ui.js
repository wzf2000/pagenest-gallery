function element(ctx, tag, className = '', text = '') { return ctx.el(tag, className, text); }
function inputField(ctx, form, label, name, { type = 'text', value = '', required = true, autocomplete = '' } = {}) {
  const row = element(ctx, 'div', 'field'); const id = 'account-mail-' + name;
  const caption = element(ctx, 'label', '', label); caption.htmlFor = id;
  const input = element(ctx, 'input'); input.id = id; input.name = name; input.type = type; input.value = value; input.required = required;
  input.maxLength = type === 'password' ? 1024 : 254; if (autocomplete) input.autocomplete = autocomplete;
  row.append(caption, input); form.append(row); return input;
}
function errorBox(ctx, form) { const box = element(ctx, 'div', 'error-box'); box.dataset.error = ''; box.hidden = true; box.setAttribute('role', 'alert'); form.append(box); return box; }
function button(ctx, form, text) { const node = element(ctx, 'button', 'button primary', text); node.type = 'submit'; form.append(node); return node; }
function current(ctx, root, version, actor = null) { return root.isConnected && ctx.state.routeVersion === version && (actor === null || ctx.state.user?.id === actor); }
function updateSession(ctx, result) { if (result.csrf) ctx.state.csrf = result.csrf; if (Object.hasOwn(result, 'user')) ctx.state.user = result.user; ctx.updateAccount?.(); }
function route(ctx, text, path) { const a = element(ctx, 'a', '', text); a.href = path; a.addEventListener('click', event => { if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return; event.preventDefault(); ctx.navigate(path); }); return a; }

export async function renderAccountMail(ctx, container, mode, version = ctx.state.routeVersion) {
  const titles = { forgot: '找回密码', 'password-reset': '设置新密码', 'email-confirm': '确认邮箱', 'email-pending': '等待邮箱确认' };
  document.body.classList.add('page-auth'); document.title = (titles[mode] || '邮箱验证') + ' - ' + (ctx.state.site?.name || '图床');
  const page = element(ctx, 'section', 'auth-page auth-page-mail'); const card = element(ctx, 'div', 'auth-card auth-mail'); const heading = element(ctx, 'h1', 'auth-title', titles[mode] || '邮箱验证'); card.append(heading); page.append(card);
  const background = ctx.state.site?.auth_background;
  if (typeof background === 'string' && /^\/assets\/[A-Za-z0-9_./-]+\.(?:jpe?g|png|webp)$/i.test(background)) page.style.setProperty('--auth-background', `url("${background}")`);
  page.append(element(ctx, 'footer', 'auth-footer', ctx.state.site?.footer_text || 'Gallery media sharing software'));
  container.replaceChildren(page); const form = element(ctx, 'form', 'account-mail-form'); card.append(form);
  let token = null;
  if (mode === 'password-reset' || mode === 'email-confirm') {
    token = new URLSearchParams(location.hash.slice(1)).get('token');
    history.replaceState(history.state, '', location.pathname + location.search);
    if (!/^[a-f0-9]{64}$/.test(token || '')) {
      card.append(element(ctx, 'p', 'error-box', '链接无效或缺少验证信息，请重新申请邮件。'), route(ctx, '重新申请', mode === 'password-reset' ? '/account/password-forgot' : '/account/email-pending'));
      return;
    }
  }
  if (ctx.state.features?.accounts === false) {
    form.append(element(ctx, 'p', 'error-box', '账户功能当前未开启。'), route(ctx, '返回登录', '/login')); return;
  }
  let mail = null; let password = null; let confirm = null;
  if (mode === 'forgot' || mode === 'email-pending') {
    form.append(element(ctx, 'p', 'muted', mode === 'forgot' ? '填写注册邮箱，我们会发送短时有效的密码重置链接。' : '请打开注册邮箱收到的确认邮件。未收到时可在这里重新发送。'));
    const supplied = new URLSearchParams(location.search).get('email') || '';
    mail = inputField(ctx, form, '邮箱地址', 'email', { type: 'email', value: supplied, autocomplete: 'email' });
  } else if (mode === 'password-reset') {
    form.append(element(ctx, 'p', 'muted', '重置后需重新登录，其他浏览器会话与API密钥会失效；已启用的两步验证仍保留。'));
    password = inputField(ctx, form, '新密码', 'password', { type: 'password', autocomplete: 'new-password' }); password.minLength = 12;
    confirm = inputField(ctx, form, '再次输入新密码', 'password_confirm', { type: 'password', autocomplete: 'new-password' }); confirm.minLength = 12;
    for (const field of [password, confirm]) field.addEventListener('input', () => confirm.setCustomValidity(''));
  } else form.append(element(ctx, 'p', 'muted', '点击按钮确认此邮箱。确认新的登录邮箱后，所有旧会话与API密钥将失效，请重新登录。'));
  const error = errorBox(ctx, form); button(ctx, form, mode === 'forgot' ? '发送找回邮件' : mode === 'email-pending' ? '重新发送确认邮件' : mode === 'password-reset' ? '保存新密码' : '确认邮箱');
  const status = element(ctx, 'p', 'success-box'); status.hidden = true; status.setAttribute('role', 'status'); card.append(status);
  const links = element(ctx, 'div', 'auth-links'); links.append(route(ctx, '返回登录', '/login')); card.append(links);
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (confirm) confirm.setCustomValidity(confirm.value === password.value ? '' : '两次密码不一致');
    if (!form.reportValidity() || !current(ctx, page, version)) return;
    ctx.setBusy(form, true); error.hidden = true; status.hidden = true;
    try {
      const endpoint = mode === 'forgot' ? 'password-forgot' : mode === 'email-pending' ? 'email-resend' : mode;
      const body = mail ? { email: mail.value } : mode === 'password-reset' ? { token, password: password.value } : { token };
      const result = await ctx.api('/api/auth/' + endpoint, { method: 'POST', body });
      if (!current(ctx, page, version)) return;
      updateSession(ctx, result);
      if (mail) { status.textContent = result.message || '如果该邮箱对应可用账号，稍后会收到操作邮件。'; status.hidden = false; }
      else {
        form.replaceChildren(); status.textContent = mode === 'password-reset' ? '新密码已保存，请使用新密码重新登录。' : '邮箱已确认，请重新登录。'; status.hidden = false;
        card.append(route(ctx, '前往登录', '/login'));
      }
    } catch (caught) { if (current(ctx, page, version)) ctx.errorArea(form, caught); }
    finally { if (form.isConnected) ctx.setBusy(form, false); }
  });
}

export async function mountAccountIdentity(ctx, container, profile, version = ctx.state.routeVersion) {
  const actor = ctx.state.user?.id; if (!actor) return;
  const root = element(ctx, 'section', 'pg-settings-card account-identity-settings');
  const head = element(ctx, 'div', 'pg-settings-card-head'); head.append(element(ctx, 'h2', '', '登录身份'), element(ctx, 'p', 'muted', '修改用户名或更换绑定登录邮箱。'));
  root.append(head);
  const rename = element(ctx, 'form', 'account-settings-form'); rename.id = 'account-username-form';
  rename.append(element(ctx, 'h3', '', '修改用户名'), element(ctx, 'p', 'muted', '旧个人主页链接将跳转至新用户名，旧名称会保留给此账号。'));
  const username = inputField(ctx, rename, '新用户名', 'username', { value: profile.username, autocomplete: 'username' }); username.maxLength = 32; username.pattern = '[A-Za-z0-9_-]{3,32}';
  const renamePassword = inputField(ctx, rename, '当前密码（或先重新验证GitHub身份）', 'rename_password', { type: 'password', required: false, autocomplete: 'current-password' });
  const renameError = errorBox(ctx, rename); button(ctx, rename, '保存用户名'); root.append(rename);
  rename.addEventListener('submit', async event => {
    event.preventDefault(); if (!rename.reportValidity() || !current(ctx, root, version, actor)) return;
    ctx.setBusy(rename, true); renameError.hidden = true;
    try {
      const result = await ctx.api('/api/account/username', { method: 'POST', body: { username: username.value, current_password: renamePassword.value } });
      if (!current(ctx, root, version, actor)) return; updateSession(ctx, result); renamePassword.value = ''; ctx.notify('用户名已更新');
      if (typeof ctx.onIdentityUpdate === 'function') ctx.onIdentityUpdate(result);
    } catch (caught) { if (current(ctx, root, version, actor)) ctx.errorArea(rename, caught); }
    finally { if (rename.isConnected) ctx.setBusy(rename, false); }
  });
  const email = element(ctx, 'form', 'account-settings-form'); email.id = 'account-email-form';
  email.append(element(ctx, 'h3', '', '修改登录邮箱'), element(ctx, 'p', 'muted', '当前邮箱：' + profile.email + (profile.email_verified ? '（已确认）' : '（待确认）')));
  const address = inputField(ctx, email, '新邮箱地址', 'new_email', { type: 'email', autocomplete: 'email' });
  const emailPassword = inputField(ctx, email, '当前密码（或先重新验证GitHub身份）', 'email_password', { type: 'password', required: false, autocomplete: 'current-password' });
  email.append(element(ctx, 'p', 'muted', '新邮箱确认前继续使用原邮箱登录；确认后需重新登录，并重新配置API密钥。'));
  const pending = element(ctx, 'div', 'notice-box');
  function showPending(value) {
    pending.replaceChildren(); pending.hidden = !value;
    if (!value) return;
    pending.append(element(ctx, 'p', '', '待确认邮箱：' + value));
    const cancel = element(ctx, 'button', 'button secondary small', '取消邮箱变更'); cancel.type = 'button'; pending.append(cancel);
    cancel.addEventListener('click', async () => {
      if (!current(ctx, root, version, actor)) return; cancel.disabled = true;
      try { await ctx.api('/api/account/email', { method: 'DELETE' }); if (current(ctx, root, version, actor)) { showPending(null); ctx.notify('已取消邮箱变更'); } }
      catch (caught) { if (current(ctx, root, version, actor)) ctx.errorArea(email, caught); }
      finally { if (cancel.isConnected) cancel.disabled = false; }
    });
  }
  showPending(profile.pending_email); root.append(pending);
  const emailError = errorBox(ctx, email); button(ctx, email, '发送新邮箱确认邮件'); root.append(email); container.append(root);
  email.addEventListener('submit', async event => {
    event.preventDefault(); if (!email.reportValidity() || !current(ctx, root, version, actor)) return;
    ctx.setBusy(email, true); emailError.hidden = true;
    try {
      const result = await ctx.api('/api/account/email', { method: 'POST', body: { email: address.value, current_password: emailPassword.value } });
      if (!current(ctx, root, version, actor)) return; emailPassword.value = ''; showPending(result.pending_email); ctx.notify('确认邮件已加入发送队列，请到新邮箱确认');
    } catch (caught) { if (current(ctx, root, version, actor)) ctx.errorArea(email, caught); }
    finally { if (email.isConnected) ctx.setBusy(email, false); }
  });
}
