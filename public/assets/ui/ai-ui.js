// Admin AI Vision & Screenshot OCR configuration, backfill & queue inspector (/manage/ai).

const TASK_DEFS = [
  { id: 'caption', labelKey: '生成画面描述 (ai_caption)' },
  { id: 'tags', labelKey: '提取智能标签 (tags)' },
  { id: 'ocr', labelKey: '提取截图文字 (ocr_text)' },
];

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
      second: '2-digit',
    }).format(new Date(iso));
  } catch {
    return String(iso);
  }
}

function jobStateBadge(ctx, state) {
  const { el, t } = ctx;
  if (state === 'done') return el('span', 'pg-badge is-ok', t('已完成'));
  if (state === 'failed') return el('span', 'pg-badge is-danger', t('已失败'));
  if (state === 'processing') return el('span', 'pg-badge is-accent', t('处理中'));
  return el('span', 'pg-badge is-warn', t('待处理'));
}

function taskShortLabel(task, t) {
  if (task === 'caption') return t('描述');
  if (task === 'tags') return t('标签');
  if (task === 'ocr') return t('文字 OCR');
  return String(task);
}

export async function renderAiAdmin(ctx, content, version) {
  const { el, t, api, notify, makeButton, routeLink, state } = ctx;
  const active = () => content.isConnected && state.routeVersion === version;

  if (!state.features.ai_tagging) {
    content.replaceChildren(
      el(
        'section',
        'pg-settings-card empty-state',
        el('h2', '', t('AI 识图与 OCR 功能未开启')),
        el('p', 'muted', t('当前站点配置默认关闭了可选异步 AI 识图与截图 OCR 模块。可在 config/features.php 或 APP_FEATURES 中开启 ai_tagging 后使用。')),
        routeLink(t('返回管理首页'), '/manage/settings', 'button secondary')
      )
    );
    return;
  }

  const root = el('div', 'pg-ai-admin');

  // Intro & stats summary card
  const head = el('section', 'pg-settings-card');
  const headTop = el('div', 'pg-settings-card-head');
  headTop.append(
    el('h1', 'settings-section-title', t('AI 识图与 OCR')),
    el('p', 'muted', t('连接 OpenAI 兼容视觉模型（支持 OpenAI、Gemini 兼容端点、硅基流动或本机 Ollama / vLLM），由独立 Worker 异步提取画面描述、智能标签与截图 OCR 文字，并立即同步至 FTS5 全文检索索引。'))
  );
  const statsGrid = el('div', 'pg-ai-stats-grid');
  statsGrid.id = 'ai-stats-grid';
  const statValues = new Map();
  for (const [key, labelKey, badgeClass] of [
    ['pending', '待处理', 'is-warn'],
    ['processing', '处理中', 'is-accent'],
    ['done', '已完成', 'is-ok'],
    ['failed', '已失败', 'is-danger'],
    ['unanalyzed_images', '未分析图片', 'is-neutral'],
  ]) {
    const statCard = el('div', 'pg-ai-stat-card');
    const val = el('strong', 'pg-ai-stat-value pg-tabular', '0');
    val.dataset.aiStat = key;
    const lbl = el('span', `pg-badge ${badgeClass}`, t(labelKey));
    statCard.append(val, lbl);
    statsGrid.append(statCard);
    statValues.set(key, val);
  }
  head.append(headTop, statsGrid);

  // Configuration form card
  const formCard = el('section', 'pg-settings-card pg-ai-config-card');
  formCard.append(el('h2', '', t('模型服务与安全策略')));
  const form = el('form', 'pg-ai-form');
  form.id = 'ai-config-form';

  const row1 = el('div', 'pg-ai-form-grid');
  const epField = el('div', 'field');
  const epLbl = el('label', '', t('OpenAI 兼容接口地址 (Endpoint URL)'));
  epLbl.htmlFor = 'ai-endpoint-url';
  const epInput = el('input');
  epInput.id = 'ai-endpoint-url';
  epInput.name = 'endpoint_url';
  epInput.type = 'url';
  epInput.maxLength = 4096;
  epInput.placeholder = 'https://api.openai.com/v1/chat/completions';
  const epHint = el('small', 'muted', t('可填写完整 /chat/completions 地址或 /v1 基础地址（自动补全 /chat/completions）。默认严禁内网、回环及云元数据地址。'));
  epField.append(epLbl, epInput, epHint);

  const modelField = el('div', 'field');
  const modelLbl = el('label', '', t('视觉模型名称 (Model)'));
  modelLbl.htmlFor = 'ai-model';
  const modelInput = el('input');
  modelInput.id = 'ai-model';
  modelInput.name = 'model';
  modelInput.type = 'text';
  modelInput.maxLength = 160;
  modelInput.placeholder = 'gpt-4o-mini / qwen2.5-vl / llava';
  modelField.append(modelLbl, modelInput);
  row1.append(epField, modelField);

  const row2 = el('div', 'pg-ai-form-grid');
  const keyField = el('div', 'field');
  const keyHead = el('div', 'pg-ai-key-head');
  const keyLbl = el('label', '', t('API 密钥（AES-256-GCM 加密存储）'));
  keyLbl.htmlFor = 'ai-api-key';
  const keyStatus = el('span', 'pg-badge is-muted', t('未配置密钥'));
  keyStatus.id = 'ai-key-status';
  keyHead.append(keyLbl, keyStatus);

  const keyInput = el('input');
  keyInput.id = 'ai-api-key';
  keyInput.name = 'api_key';
  keyInput.type = 'password';
  keyInput.maxLength = 1024;
  keyInput.autocomplete = 'new-password';
  keyInput.placeholder = t('留空保持原密钥不变；本地 Ollama 等无鉴权服务可不填');

  const clearKeyWrap = el('label', 'settings-checkbox check-option');
  clearKeyWrap.id = 'ai-clear-api-key-wrap';
  clearKeyWrap.hidden = true;
  const clearKeyCheck = el('input');
  clearKeyCheck.type = 'checkbox';
  clearKeyCheck.id = 'ai-clear-api-key';
  clearKeyCheck.name = 'clear_api_key';
  clearKeyWrap.append(clearKeyCheck, el('span', '', t('清除已保存的 API 密钥')));
  keyField.append(keyHead, keyInput, clearKeyWrap);

  const timeoutField = el('div', 'field');
  const timeoutLbl = el('label', '', t('请求超时上限（秒，2–120）'));
  timeoutLbl.htmlFor = 'ai-timeout';
  const timeoutInput = el('input');
  timeoutInput.id = 'ai-timeout';
  timeoutInput.name = 'timeout_seconds';
  timeoutInput.type = 'number';
  timeoutInput.min = '2';
  timeoutInput.max = '120';
  timeoutInput.step = '1';
  timeoutInput.value = '30';
  timeoutField.append(timeoutLbl, timeoutInput);
  row2.append(keyField, timeoutField);

  const tasksField = el('div', 'field');
  tasksField.append(el('span', 'pg-field-label', t('默认分析任务')));
  const tasksGrid = el('div', 'pg-ai-tasks-grid');
  tasksGrid.id = 'ai-tasks-group';
  const taskChecks = new Map();
  for (const def of TASK_DEFS) {
    const lbl = el('label', 'settings-checkbox check-option');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.name = 'tasks';
    cb.value = def.id;
    cb.checked = true;
    lbl.append(cb, el('span', '', t(def.labelKey)));
    tasksGrid.append(lbl);
    taskChecks.set(def.id, cb);
  }
  tasksField.append(tasksGrid);

  const autoWrap = el('label', 'settings-checkbox check-option');
  const autoCheck = el('input');
  autoCheck.type = 'checkbox';
  autoCheck.id = 'ai-auto-on-upload';
  autoCheck.name = 'auto_on_upload';
  autoWrap.append(autoCheck, el('span', '', t('上传图片完成后自动异步入队 AI 分析（不阻塞上传响应）')));

  const loopbackWrap = el('label', 'settings-checkbox check-option');
  const loopbackCheck = el('input');
  loopbackCheck.type = 'checkbox';
  loopbackCheck.id = 'ai-allow-loopback';
  loopbackCheck.name = 'allow_loopback';
  loopbackWrap.append(loopbackCheck, el('span', '', t('显式允许访问本机回环地址（127.0.0.1 / ::1 / localhost，仅用于本机 Ollama / vLLM；始终禁止云元数据 169.254.169.254 与内网段）')));

  const formErr = el('div', 'error-box');
  formErr.id = 'ai-config-error';
  formErr.hidden = true;

  const formActions = el('div', 'form-actions');
  const saveBtn = el('button', 'button primary', t('保存 AI 配置'));
  saveBtn.id = 'ai-config-save';
  saveBtn.type = 'submit';
  formActions.append(saveBtn);

  form.append(row1, row2, tasksField, autoWrap, loopbackWrap, formErr, formActions);
  formCard.append(form);

  // Batch backfill card
  const backfillCard = el('section', 'pg-settings-card pg-ai-backfill-card');
  backfillCard.id = 'ai-backfill-card';
  backfillCard.append(
    el('h2', '', t('批量回填存量图片')),
    el('p', 'muted', t('按批量上限将尚未生成描述/OCR 且无活跃队列任务的存量有效图片加入 ai_jobs 队列，避免重复入队。'))
  );
  const backfillRow = el('div', 'pg-ai-backfill-row');
  const backfillLimitSelect = el('select');
  backfillLimitSelect.id = 'ai-backfill-limit';
  backfillLimitSelect.setAttribute('aria-label', t('回填批量上限'));
  for (const num of [20, 50, 100, 200, 500]) {
    const opt = el('option', '', `${num} ${t('张')}`);
    opt.value = String(num);
    if (num === 50) opt.selected = true;
    backfillLimitSelect.append(opt);
  }
  const backfillBtn = makeButton(t('批量回填存量图片'), 'secondary', () => runBackfill());
  backfillBtn.id = 'ai-backfill-btn';
  const backfillResult = el('span', 'muted pg-ai-backfill-result', '');
  backfillResult.id = 'ai-backfill-result';
  backfillRow.append(backfillLimitSelect, backfillBtn, backfillResult);
  backfillCard.append(backfillRow);

  // Jobs queue table card
  const jobsCard = el('section', 'pg-settings-card pg-ai-jobs-card');
  jobsCard.id = 'ai-jobs-card';
  const jobsHead = el('div', 'pg-webhooks-deliveries-head');
  jobsHead.append(el('h2', '', t('AI 异步任务队列')));
  const jobFilters = el('div', 'pg-webhooks-delivery-filters');
  const stateSelect = el('select');
  stateSelect.id = 'ai-job-state';
  stateSelect.setAttribute('aria-label', t('按任务状态筛选'));
  for (const [val, labelKey] of [
    ['', '全部状态'],
    ['pending', '待处理'],
    ['processing', '处理中'],
    ['done', '已完成'],
    ['failed', '已失败'],
  ]) {
    const opt = el('option', '', t(labelKey));
    opt.value = val;
    stateSelect.append(opt);
  }
  const refreshBtn = makeButton(t('刷新任务'), 'secondary small', () => loadAll(jobsPage));
  refreshBtn.id = 'ai-jobs-refresh';
  jobFilters.append(stateSelect, refreshBtn);
  jobsHead.append(jobFilters);

  const jobsWrap = el('div', 'pg-ai-jobs-wrap');
  jobsWrap.id = 'ai-jobs-wrap';
  jobsWrap.append(el('p', 'muted', t('正在读取 AI 任务队列…')));
  const jobsPager = el('div', 'pg-webhooks-pager');
  jobsPager.id = 'ai-jobs-pager';
  jobsCard.append(jobsHead, jobsWrap, jobsPager);

  root.append(head, formCard, backfillCard, jobsCard);
  content.replaceChildren(root);

  let jobsPage = 1;

  function applyStats(stats) {
    if (!stats || typeof stats !== 'object') return;
    for (const [key, node] of statValues.entries()) {
      node.textContent = String(Number(stats[key] || 0));
    }
  }

  function applyConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    epInput.value = cfg.endpoint_url || '';
    modelInput.value = cfg.model || '';
    keyInput.value = '';
    timeoutInput.value = String(cfg.timeout_seconds || 30);
    autoCheck.checked = Boolean(cfg.auto_on_upload);
    loopbackCheck.checked = Boolean(cfg.allow_loopback);
    clearKeyCheck.checked = false;

    const hasKey = Boolean(cfg.has_api_key);
    keyStatus.className = hasKey ? 'pg-badge is-ok' : 'pg-badge is-muted';
    keyStatus.textContent = hasKey ? t('已配置加密密钥') : t('未配置密钥');
    clearKeyWrap.hidden = !hasKey;

    const activeTasks = new Set(Array.isArray(cfg.tasks) ? cfg.tasks : ['caption', 'tags', 'ocr']);
    for (const [taskId, cb] of taskChecks.entries()) {
      cb.checked = activeTasks.has(taskId);
    }
  }

  function renderJobs(data) {
    const items = Array.isArray(data?.items) ? data.items : [];
    if (!items.length) {
      jobsWrap.replaceChildren(el('p', 'muted', t('暂无符合条件的 AI 分析任务记录。')));
      jobsPager.replaceChildren();
      return;
    }

    const tableWrap = el('div', 'management-table-wrap manage-table-wrap');
    const table = el('table', 'management-table manage-table');
    table.id = 'ai-jobs-table';
    const thead = el('thead');
    const headRow = el('tr');
    for (const h of [t('创建时间'), t('图片'), t('任务'), t('状态'), t('尝试次数'), t('完成/重试时间'), t('错误信息')]) {
      headRow.append(el('th', '', h));
    }
    thead.append(headRow);
    const tbody = el('tbody');

    for (const row of items) {
      const tr = el('tr');
      tr.dataset.aiJobId = row.id;
      tr.dataset.aiJobState = row.state;

      const imgCell = el('td', 'pg-ai-job-img');
      const imgTitle = row.image_title || row.image_filename || row.image_id;
      if (row.thumb_url) {
        imgCell.append(routeLink(imgTitle, '/image/' + encodeURIComponent(row.image_id)));
      } else {
        imgCell.append(el('span', 'muted', imgTitle));
      }

      const taskCell = el('td', '');
      const chips = el('div', 'pg-ai-task-chips');
      for (const taskId of row.tasks || []) {
        chips.append(el('span', 'pg-badge is-neutral', taskShortLabel(taskId, t)));
      }
      taskCell.append(chips);

      const stateCell = el('td');
      stateCell.append(jobStateBadge(ctx, row.state));

      tr.append(
        el('td', 'pg-tabular', formatTime(row.created_at, ctx)),
        imgCell,
        taskCell,
        stateCell,
        el('td', 'pg-tabular', `${row.attempts ?? 0} / 5`),
        el('td', 'pg-tabular', formatTime(row.finished_at || row.next_attempt_at, ctx)),
        el('td', 'pg-webhook-err-cell', row.last_error || '—')
      );
      tbody.append(tr);
    }

    table.append(thead, tbody);
    tableWrap.append(table);
    jobsWrap.replaceChildren(tableWrap);

    const pagerNodes = [];
    if ((data.pages || 1) > 1) {
      if (data.page > 1) {
        pagerNodes.push(makeButton(t('上一页'), 'secondary small', () => loadJobs(data.page - 1)));
      }
      pagerNodes.push(el('span', 'muted pg-tabular', `${data.page} / ${data.pages} (${data.total})`));
      if (data.page < data.pages) {
        pagerNodes.push(makeButton(t('下一页'), 'secondary small', () => loadJobs(data.page + 1)));
      }
    }
    jobsPager.replaceChildren(...pagerNodes);
  }

  async function loadConfig() {
    const data = await api('/api/manage/ai');
    if (!active()) return;
    applyConfig(data.config);
    applyStats(data.stats);
  }

  async function loadJobs(pageNum = 1) {
    jobsPage = pageNum;
    const qs = new URLSearchParams({
      page: String(jobsPage),
      per_page: '15',
    });
    if (stateSelect.value) qs.set('state', stateSelect.value);
    try {
      const data = await api('/api/manage/ai/jobs?' + qs.toString());
      if (!active()) return;
      applyStats(data.stats);
      renderJobs(data);
    } catch (error) {
      if (!active()) return;
      jobsWrap.replaceChildren(el('div', 'error-box', error.message || t('无法读取 AI 任务队列')));
    }
  }

  async function loadAll(pageNum = 1) {
    try {
      await Promise.all([loadConfig(), loadJobs(pageNum)]);
    } catch (error) {
      if (!active()) return;
      formErr.textContent = error.message || t('无法读取 AI 配置');
      formErr.hidden = false;
    }
  }

  async function runBackfill() {
    if (backfillBtn.disabled) return;
    backfillBtn.disabled = true;
    backfillResult.textContent = '';
    try {
      const limit = Number(backfillLimitSelect.value) || 50;
      const res = await api('/api/manage/ai/backfill', {
        method: 'POST',
        body: { limit },
      });
      if (!active()) return;
      applyStats(res.stats);
      const msg = `${t('已入队')} ${Number(res.queued || 0)} ${t('张待分析图片')}`;
      backfillResult.textContent = msg;
      notify?.(msg);
      await loadJobs(1);
    } catch (error) {
      if (!active()) return;
      notify?.(error.message || t('批量回填失败'), 'error');
    } finally {
      if (backfillBtn.isConnected) backfillBtn.disabled = false;
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saveBtn.disabled) return;
    formErr.hidden = true;

    const selectedTasks = TASK_DEFS.map((d) => d.id).filter((id) => taskChecks.get(id)?.checked);
    if (!selectedTasks.length) {
      formErr.textContent = t('请至少选择一项 AI 分析任务');
      formErr.hidden = false;
      return;
    }
    const timeoutVal = Math.round(Number(timeoutInput.value));
    if (!Number.isFinite(timeoutVal) || timeoutVal < 2 || timeoutVal > 120) {
      formErr.textContent = t('请求超时时间需为 2–120 秒之间的整数');
      formErr.hidden = false;
      return;
    }

    saveBtn.disabled = true;
    try {
      const payload = {
        endpoint_url: epInput.value.trim(),
        model: modelInput.value.trim(),
        auto_on_upload: autoCheck.checked,
        allow_loopback: loopbackCheck.checked,
        tasks: selectedTasks,
        timeout_seconds: timeoutVal,
      };
      if (clearKeyCheck.checked) {
        payload.clear_api_key = true;
      } else if (keyInput.value !== '') {
        payload.api_key = keyInput.value;
      }
      const res = await api('/api/manage/ai', { method: 'PATCH', body: payload });
      if (!active()) return;
      applyConfig(res.config);
      applyStats(res.stats);
      notify?.(t('AI 配置已保存'));
    } catch (error) {
      if (!active()) return;
      formErr.textContent = error.message || t('保存 AI 配置失败');
      formErr.hidden = false;
    } finally {
      if (saveBtn.isConnected) saveBtn.disabled = false;
    }
  });

  stateSelect.addEventListener('change', () => loadJobs(1));

  await loadAll(1);
}
