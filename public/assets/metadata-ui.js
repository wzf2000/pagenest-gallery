// Shared metadata form controls. All labels from users are inserted as text.
let editorSequence = 0;
const validId = (value) => typeof value === 'string' && /^[a-f0-9]{20}$/.test(value);
const makeNode = (context, tag, className = '', text = '') => {
  if (typeof context.el === 'function') return context.el(tag, className, text);
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = String(text);
  return node;
};
const normalizedTags = (value) => {
  const values = String(value).split(/[,，]/u).map((name) => name.trim().normalize('NFKC')).filter(Boolean);
  const seen = new Set();
  return values.filter((name) => {
    const key = name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * Append controls and return {ready, read}. Await ready before enabling submit.
 * read() preserves a previously selected category if category loading fails.
 */
export function mountEditor(context, container, image = null) {
  const { api, features = {} } = context;
  const sequence = ++editorSequence;
  let tagInput = null, categorySelect = null, categoriesReady = !features.categories;
  const tasks = [];
  if (features.tags) {
    const field = makeNode(context, 'div', 'field metadata-tags-field');
    const label = makeNode(context, 'label', '', '标签');
    const input = makeNode(context, 'input');
    input.id = `metadata-tags-${sequence}`;
    input.name = 'tags'; input.type = 'text'; input.maxLength = 1100;
    input.autocomplete = 'off'; input.placeholder = '旅行, 风景';
    input.value = (Array.isArray(image?.tags) ? image.tags : []).map((tag) => tag.name).join(', ');
    label.htmlFor = input.id;
    const hint = makeNode(context, 'span', 'muted form-hint', '用逗号分隔，最多 20 个标签，每个不超过 50 个字符。');
    const suggestions = makeNode(context, 'datalist'); suggestions.id = `metadata-tags-options-${sequence}`;
    input.setAttribute('list', suggestions.id);
    field.append(label, input, hint, suggestions); container.append(field); tagInput = input;
    let timer = null, requestVersion = 0;
    input.addEventListener('input', () => {
      clearTimeout(timer); const version = ++requestVersion;
      const parts = input.value.split(/[,，]/u); const prefix = parts.pop().trim();
      suggestions.replaceChildren();
      if (!prefix || [...prefix].length > 50) return;
      timer = setTimeout(async () => {
        if (!input.isConnected) return;
        try {
          const response = await api('/api/tags?q=' + encodeURIComponent(prefix));
          if (!input.isConnected || version !== requestVersion || !Array.isArray(response.items)) return;
          const head = parts.map((name) => name.trim()).filter(Boolean);
          for (const tag of response.items.slice(0, 20)) {
            if (typeof tag.name !== 'string') continue;
            const option = makeNode(context, 'option'); option.value = [...head, tag.name].join(', '); suggestions.append(option);
          }
        } catch { /* Suggestions are optional; manual tag entry remains available. */ }
      }, 250);
    });
  }
  if (features.categories) {
    const field = makeNode(context, 'div', 'field metadata-category-field');
    const label = makeNode(context, 'label', '', '分类');
    const select = makeNode(context, 'select');
    select.id = `metadata-category-${sequence}`; select.name = 'category_id'; select.disabled = true;
    label.htmlFor = select.id;
    const none = makeNode(context, 'option', '', '不属于分类'); none.value = ''; select.append(none);
    const original = image?.category && validId(image.category.id) ? image.category : null;
    // Retain current data before fetching; a failed request must never clear it.
    if (original) {
      const current = makeNode(context, 'option', '', original.name); current.value = original.id;
      select.append(current); select.value = original.id;
    }
    const error = makeNode(context, 'div', 'error-box'); error.hidden = true; error.setAttribute('role', 'alert');
    field.append(label, select, error); container.append(field); categorySelect = select;
    const load = (async () => {
      try {
        const response = await api('/api/categories');
        if (!Array.isArray(response.items)) throw new Error('分类响应格式无效');
        const selected = select.value;
        const options = [none];
        for (const category of response.items) {
          if (!validId(category.id) || typeof category.name !== 'string') continue;
          const option = makeNode(context, 'option', '', category.name); option.value = category.id; options.push(option);
        }
        if (original && !options.some((option) => option.value === original.id)) {
          const current = makeNode(context, 'option', '', original.name); current.value = original.id; options.push(current);
        }
        select.replaceChildren(...options); select.value = selected;
        categoriesReady = true; select.disabled = false;
      } catch (cause) {
        error.textContent = '无法读取分类，请重新打开此表单后再试。'; error.hidden = false;
        throw cause;
      }
    })();
    tasks.push(load);
  }
  const ready = Promise.all(tasks).then(() => undefined);
  // The caller can still await the original rejection; avoid an unhandled one
  // when the surrounding dialog is closed while requests are in flight.
  ready.catch(() => {});
  return {
    ready,
    read() {
      if (!categoriesReady) throw new Error('分类尚未成功加载，请稍后重试。');
      const data = {};
      if (tagInput) data.tags = normalizedTags(tagInput.value);
      if (categorySelect) data.category_id = categorySelect.value || null;
      return data;
    },
  };
}

export function renderMetadataLinks(context, container, image) {
  const { features = {} } = context;
  const link = (label, path, className) => {
    if (typeof context.routeLink === 'function') return context.routeLink(label, path, className);
    const node = makeNode(context, 'a', className, label); node.href = path; node.dataset.route = ''; return node;
  };
  if (features.categories && validId(image?.category?.id)) {
    container.append(link(image.category.name, '/category/' + image.category.id, 'metadata-category'));
  }
  if (features.tags && Array.isArray(image?.tags)) {
    for (const tag of image.tags) {
      if (validId(tag.id) && typeof tag.name === 'string') container.append(link('#' + tag.name, '/tag/' + tag.id, 'metadata-tag'));
    }
  }
  return container;
}
