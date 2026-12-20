// Active browser session & device management (/settings/sessions) with mass API key revocation.

import { openConfirmModal } from './settings-shell.js';

function deviceIcon(os) {
  const isMobile = os === 'iOS' || os === 'Android';
  const paths = isMobile
    ? ['M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z', 'M12 18h.01']
    : ['M3 4h18a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z', 'M8 21h8', 'M12 17v4'];
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.7',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  })) {
    svg.setAttribute(k, v);
  }
  for (const d of paths) {
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

function formatTime(iso, ctx) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  try {
    const lang = typeof ctx.currentLanguage === 'function' ? ctx.currentLanguage() : undefined;
    return new Intl.DateTimeFormat(lang || undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return date.toISOString().replace('T', ' ').slice(0, 16);
  }
}

export async function renderSessionsSettings(ctx, target, version) {
  const { el, t, api, notify, navigate, state, makeButton, updateAccount } = ctx;
  target.replaceChildren(el('div', 'loading', t('正在读取活跃设备…')));

  let payload;
  try {
    payload = await api('/api/account/sessions', { signal: state.routeController?.signal });
  } catch (error) {
    if (version !== state.routeVersion) return;
    target.replaceChildren(el('div', 'error-box', error.message || t('无法加载活跃设备列表')));
    return;
  }
  if (version !== state.routeVersion) return;

  const draw = (data) => {
    const items = Array.isArray(data?.items) ? data.items : [];
    const activeKeysCount = Number(data?.active_api_keys_count || 0);
    const otherCount = items.filter((item) => !item.is_current).length;

    const wrap = el('div', 'pg-sessions-view');
    wrap.id = 'sessions-view';

    // Active sessions card
    const card = el('section', 'pg-settings-card pg-settings-card-wide');
    const head = el('div', 'pg-settings-card-head pg-sessions-card-head');
    const headText = el('div', 'pg-sessions-head-text');
    const titleRow = el('div', 'pg-sessions-title-row');
    titleRow.append(
      el('h2', '', t('活跃设备与会话')),
      el('span', 'pg-session-count tabular-nums', `${items.length} ${t('台设备')}`),
    );
    headText.append(
      titleRow,
      el('p', 'muted', t('查看当前登录此账号的所有浏览器设备。若发现异常设备，请立即下线并修改密码。')),
    );

    const revokeOthersBtn = makeButton(
      t('退出其他所有设备'),
      'danger small',
      () => {
        openConfirmModal(ctx, {
          title: t('退出其他所有设备'),
          message: t('将立即下线除当前浏览器外的全部活跃设备，无需重置密码，当前设备将保持登录状态。'),
          confirmLabel: t('确认退出其他设备'),
          cancelLabel: t('取消'),
          danger: true,
          onConfirm: async () => {
            const res = await api('/api/account/sessions/revoke-others', { method: 'POST', body: {} });
            const count = Number(res?.revoked_count || 0);
            notify(count > 0 ? `${t('已下线其他设备')} (${count})` : t('没有其他需要下线的设备'));
            const refreshed = await api('/api/account/sessions');
            if (version === state.routeVersion) draw(refreshed);
          },
        });
      },
    );
    revokeOthersBtn.id = 'sessions-revoke-others-btn';
    revokeOthersBtn.disabled = otherCount === 0;

    head.append(headText, revokeOthersBtn);
    card.append(head);

    if (items.length === 0) {
      card.append(el('p', 'muted pg-sessions-empty', t('当前暂无活跃设备记录。')));
    } else {
      const list = el('div', 'pg-sessions-list');
      list.id = 'sessions-list';
      list.setAttribute('role', 'list');

      for (const session of items) {
        const row = el('article', `pg-session-item${session.is_current ? ' is-current' : ''}`);
        row.dataset.sessionId = session.id;
        row.setAttribute('role', 'listitem');

        const iconBox = el('span', `pg-session-icon${session.is_current ? ' is-current' : ''}`);
        iconBox.append(deviceIcon(session.os));

        const body = el('div', 'pg-session-body');
        const topRow = el('div', 'pg-session-top');
        const labelText = session.device_label && session.device_label !== 'Unknown'
          ? session.device_label
          : t('未知设备');
        topRow.append(el('strong', 'pg-session-label', labelText));

        if (session.is_current) {
          const curBadge = el('span', 'pg-session-badge is-current', t('当前设备'));
          curBadge.dataset.badge = 'current';
          topRow.append(curBadge);
        }

        const meta = el('div', 'pg-session-meta muted tabular-nums');
        const ipText = session.ip_address || '—';
        meta.append(
          el('span', '', `IP: ${ipText}`),
          el('span', '', `${t('最近活跃')}: ${formatTime(session.last_seen_at, ctx)}`),
          el('span', '', `${t('首次登录')}: ${formatTime(session.created_at, ctx)}`),
          el('span', '', `${t('到期')}: ${formatTime(session.expires_at, ctx)}`),
        );
        body.append(topRow, meta);

        if (session.user_agent) {
          const uaEl = el('div', 'pg-session-ua muted', session.user_agent);
          uaEl.title = session.user_agent;
          body.append(uaEl);
        }

        const actions = el('div', 'pg-session-actions');
        const revokeBtn = makeButton(
          session.is_current ? t('退出当前设备') : t('下线'),
          session.is_current ? 'ghost small' : 'secondary small',
          () => {
            openConfirmModal(ctx, {
              title: session.is_current ? t('退出当前设备') : t('下线该设备'),
              message: session.is_current
                ? t('确认下线当前浏览器会话？下线后将返回登录页面。')
                : t('确认立即下线该设备？该设备的下一次请求将立即失效并需要重新登录。'),
              confirmLabel: session.is_current ? t('确认退出') : t('确认下线'),
              cancelLabel: t('取消'),
              danger: true,
              onConfirm: async () => {
                const res = await api(`/api/account/sessions/${encodeURIComponent(session.id)}`, { method: 'DELETE' });
                if (res?.signed_out) {
                  if (res.csrf) state.csrf = res.csrf;
                  state.user = null;
                  updateAccount?.();
                  notify(t('当前设备已退出登录'));
                  navigate('/login', { replace: true });
                  return;
                }
                notify(t('设备已下线'));
                const refreshed = await api('/api/account/sessions');
                if (version === state.routeVersion) draw(refreshed);
              },
            });
          },
        );
        revokeBtn.classList.add('pg-session-revoke-btn');
        revokeBtn.dataset.action = 'revoke-session';
        actions.append(revokeBtn);

        row.append(iconBox, body, actions);
        list.append(row);
      }
      card.append(list);
    }

    wrap.append(card);

    // Danger zone: revoke all API keys
    if (state.features?.api_keys) {
      const dangerCard = el('section', 'pg-settings-card pg-settings-card-wide pg-sessions-danger-card');
      const dHead = el('div', 'pg-settings-card-head pg-sessions-card-head');
      const dText = el('div', 'pg-sessions-head-text');
      const dTitleRow = el('div', 'pg-sessions-title-row');
      const keysBadge = el('span', 'pg-session-count tabular-nums', `${activeKeysCount} ${t('个有效密钥')}`);
      keysBadge.id = 'sessions-api-keys-count';
      dTitleRow.append(el('h2', '', t('API 密钥应急吊销')), keysBadge);
      dText.append(
        dTitleRow,
        el('p', 'muted', t('如怀疑 CLI、MCP 或第三方上传工具的令牌泄露，可一键永久吊销当前账号下的全部 API Keys。')),
      );

      const revokeKeysBtn = makeButton(
        t('吊销全部 API Keys'),
        'danger small',
        () => {
          openConfirmModal(ctx, {
            title: t('吊销全部 API Keys'),
            message: t('此操作将永久删除当前账号下的所有 API Keys，所有使用 Bearer 令牌的客户端将立即收到 401，无法撤销。'),
            confirmLabel: t('确认全部吊销'),
            cancelLabel: t('取消'),
            danger: true,
            onConfirm: async () => {
              const res = await api('/api/account/api-keys/revoke-all', { method: 'POST', body: {} });
              const count = Number(res?.revoked_count || 0);
              notify(count > 0 ? `${t('已吊销全部 API Keys')} (${count})` : t('当前没有可吊销的 API Keys'));
              const refreshed = await api('/api/account/sessions');
              if (version === state.routeVersion) draw(refreshed);
            },
          });
        },
      );
      revokeKeysBtn.id = 'sessions-revoke-keys-btn';
      revokeKeysBtn.disabled = activeKeysCount === 0;

      dHead.append(dText, revokeKeysBtn);
      dangerCard.append(dHead);
      wrap.append(dangerCard);
    }

    target.replaceChildren(wrap);
  };

  draw(payload);
}
