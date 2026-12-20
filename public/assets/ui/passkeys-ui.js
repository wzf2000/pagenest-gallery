// Zero-dependency WebAuthn / Passkey client helpers and /settings/security management card.
import { openConfirmModal } from './settings-shell.js';

export function isWebAuthnSupported() {
  return typeof window !== 'undefined'
    && typeof window.PublicKeyCredential !== 'undefined'
    && typeof navigator !== 'undefined'
    && Boolean(navigator.credentials?.create)
    && Boolean(navigator.credentials?.get);
}

export function b64uToBytes(base64url) {
  const padded = String(base64url).replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + '='.repeat(padLen));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function bytesToB64u(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function algLabel(alg) {
  if (alg === -7) return 'ES256';
  if (alg === -257) return 'RS256';
  return `ALG ${alg}`;
}

function formatTime(iso, ctx) {
  if (!iso) return '—';
  try {
    const lang = ctx.currentLanguage?.() === 'en' ? 'en-US' : 'zh-CN';
    return new Intl.DateTimeFormat(lang, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return String(iso);
  }
}

export async function loginWithPasskey(ctx, { username = '', next = '/' } = {}) {
  if (!isWebAuthnSupported()) {
    throw new Error(ctx.t('当前浏览器不支持通行密钥（WebAuthn）。'));
  }
  const options = await ctx.api('/api/auth/passkey/options', {
    method: 'POST',
    body: { username: String(username || '').trim() },
  });
  const publicKey = {
    challenge: b64uToBytes(options.challenge),
    timeout: options.timeout || 60000,
    rpId: options.rpId,
    userVerification: options.userVerification || 'preferred',
  };
  if (Array.isArray(options.allowCredentials) && options.allowCredentials.length > 0) {
    publicKey.allowCredentials = options.allowCredentials.map((cred) => ({
      type: cred.type || 'public-key',
      id: b64uToBytes(cred.id),
      ...(Array.isArray(cred.transports) ? { transports: cred.transports } : {}),
    }));
  }
  const assertion = await navigator.credentials.get({ publicKey });
  if (!assertion) {
    throw new Error(ctx.t('通行密钥验证已取消。'));
  }
  const payload = {
    next,
    credential: {
      id: assertion.id || bytesToB64u(assertion.rawId),
      rawId: bytesToB64u(assertion.rawId),
      type: assertion.type || 'public-key',
      response: {
        clientDataJSON: bytesToB64u(assertion.response.clientDataJSON),
        authenticatorData: bytesToB64u(assertion.response.authenticatorData),
        signature: bytesToB64u(assertion.response.signature),
      },
    },
  };
  return ctx.api('/api/auth/passkey/verify', { method: 'POST', body: payload });
}

export async function renderPasskeysCard(ctx, container, version, actor) {
  const { el, t, api, notify, makeButton, state } = ctx;
  const active = () => container.isConnected && version === state.routeVersion && actor === state.user?.id;

  const card = el('section', 'pg-settings-card pg-passkeys-card');
  card.id = 'passkeys-settings';
  const head = el('div', 'pg-settings-card-head');
  head.append(
    el('h2', '', t('通行密钥（Passkeys / WebAuthn）')),
    el('p', 'muted', t('绑定设备生物识别、安全密钥或系统密码管理器，实现免密码安全登录（每个账号最多 10 个）。'))
  );
  card.append(head);

  const errBox = el('div', 'error-box');
  errBox.hidden = true;
  errBox.setAttribute('role', 'alert');
  card.append(errBox);

  const supported = isWebAuthnSupported();
  if (supported) {
    const addRow = el('div', 'pg-passkey-add-row');
    const nameInput = el('input', 'pg-passkey-name-input');
    nameInput.id = 'passkey-new-name';
    nameInput.type = 'text';
    nameInput.maxLength = 64;
    nameInput.placeholder = t('设备名称（例如：MacBook Touch ID）');
    nameInput.setAttribute('aria-label', t('新通行密钥名称'));
    const addBtn = makeButton(t('添加通行密钥'), 'primary', async () => {
      if (addBtn.disabled) return;
      errBox.hidden = true;
      addBtn.disabled = true;
      try {
        const opts = await api('/api/account/passkeys/register/options', { method: 'POST', body: {} });
        if (!active()) return;
        const publicKey = {
          rp: opts.rp,
          user: {
            ...opts.user,
            id: b64uToBytes(opts.user.id),
          },
          challenge: b64uToBytes(opts.challenge),
          pubKeyCredParams: opts.pubKeyCredParams,
          timeout: opts.timeout || 60000,
          excludeCredentials: (opts.excludeCredentials || []).map((cred) => ({
            type: cred.type || 'public-key',
            id: b64uToBytes(cred.id),
            ...(Array.isArray(cred.transports) ? { transports: cred.transports } : {}),
          })),
          authenticatorSelection: opts.authenticatorSelection || {
            residentKey: 'preferred',
            userVerification: 'preferred',
          },
          attestation: opts.attestation || 'none',
        };
        const created = await navigator.credentials.create({ publicKey });
        if (!created) throw new Error(t('已取消创建通行密钥。'));
        const transports = typeof created.response.getTransports === 'function'
          ? created.response.getTransports()
          : [];
        const label = nameInput.value.trim() || 'Passkey';
        await api('/api/account/passkeys/register/verify', {
          method: 'POST',
          body: {
            name: label,
            credential: {
              id: created.id || bytesToB64u(created.rawId),
              rawId: bytesToB64u(created.rawId),
              type: created.type || 'public-key',
              response: {
                clientDataJSON: bytesToB64u(created.response.clientDataJSON),
                attestationObject: bytesToB64u(created.response.attestationObject),
                transports,
              },
            },
          },
        });
        if (!active()) return;
        nameInput.value = '';
        notify?.(t('通行密钥已添加'));
        await loadList();
      } catch (error) {
        if (!active()) return;
        errBox.textContent = error?.message || t('添加通行密钥失败');
        errBox.hidden = false;
      } finally {
        addBtn.disabled = false;
      }
    });
    addBtn.id = 'passkey-add-btn';
    addRow.append(nameInput, addBtn);
    card.append(addRow);
  } else {
    card.append(el('p', 'notice', t('当前浏览器不支持通行密钥（WebAuthn），请使用支持 FIDO2 的现代浏览器。')));
  }

  const listWrap = el('div', 'pg-passkeys-list');
  listWrap.id = 'passkeys-list';
  listWrap.append(el('p', 'muted', t('正在读取已绑定的通行密钥…')));
  card.append(listWrap);
  container.append(card);

  async function loadList() {
    if (!active()) return;
    try {
      const data = await api('/api/account/passkeys', { signal: state.routeController?.signal });
      if (!active()) return;
      const items = Array.isArray(data?.items) ? data.items : [];
      if (!items.length) {
        listWrap.replaceChildren(el('p', 'muted pg-passkeys-empty', t('尚未绑定任何通行密钥。')));
        return;
      }
      const list = el('div', 'pg-passkeys-items');
      for (const item of items) {
        const row = el('div', 'pg-passkey-item');
        row.dataset.passkeyId = item.id;

        const info = el('div', 'pg-passkey-info');
        const titleRow = el('div', 'pg-passkey-title-row');
        const nameEl = el('strong', '', item.name || 'Passkey');
        titleRow.append(nameEl, el('span', 'pg-badge is-neutral', algLabel(item.alg)));
        const meta = el(
          'div',
          'muted pg-passkey-meta pg-tabular',
          `${t('创建于')} ${formatTime(item.created_at, ctx)} · ${t('最近使用')} ${item.last_used_at ? formatTime(item.last_used_at, ctx) : t('未使用')}`
        );
        info.append(titleRow, meta);

        const renameInput = el('input', 'pg-passkey-rename-input');
        renameInput.type = 'text';
        renameInput.maxLength = 64;
        renameInput.value = item.name || '';
        renameInput.hidden = true;
        renameInput.setAttribute('aria-label', t('重命名通行密钥'));

        const actions = el('div', 'pg-passkey-actions');
        const renameBtn = makeButton(t('重命名'), 'secondary small', async () => {
          if (renameInput.hidden) {
            renameInput.hidden = false;
            renameBtn.textContent = t('保存');
            renameInput.focus();
            renameInput.select();
            return;
          }
          const nextName = renameInput.value.trim();
          if (!nextName) return;
          renameBtn.disabled = true;
          errBox.hidden = true;
          try {
            await api(`/api/account/passkeys/${encodeURIComponent(item.id)}`, {
              method: 'PATCH',
              body: { name: nextName },
            });
            if (!active()) return;
            notify?.(t('通行密钥名称已更新'));
            await loadList();
          } catch (error) {
            if (!active()) return;
            errBox.textContent = error?.message || t('重命名失败');
            errBox.hidden = false;
            renameBtn.disabled = false;
          }
        });
        renameBtn.dataset.renamePasskey = item.id;

        const delBtn = makeButton(t('删除'), 'danger small', () => {
          openConfirmModal(ctx, {
            title: t('删除通行密钥'),
            message: `${t('确认删除通行密钥')} “${item.name || 'Passkey'}”？${t('删除后将无法再使用此设备免密码登录。')}`,
            confirmLabel: t('确认删除'),
            cancelLabel: t('取消'),
            danger: true,
            onConfirm: async () => {
              await api(`/api/account/passkeys/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
              if (!active()) return;
              notify?.(t('通行密钥已删除'));
              await loadList();
            },
          });
        });
        delBtn.dataset.deletePasskey = item.id;

        actions.append(renameInput, renameBtn, delBtn);
        row.append(info, actions);
        list.append(row);
      }
      listWrap.replaceChildren(list);
    } catch (error) {
      if (!active() || error?.name === 'AbortError') return;
      listWrap.replaceChildren(el('div', 'error-box', error?.message || t('无法读取通行密钥列表')));
    }
  }

  await loadList();
}
