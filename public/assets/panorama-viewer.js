// Local equirectangular viewer. Media always comes from the authorized application URL.
const VERTEX = `
attribute vec2 position;
varying vec2 uv;
void main() { uv = position * 0.5 + 0.5; gl_Position = vec4(position, 0.0, 1.0); }
`;
const FRAGMENT = `
precision mediump float;
varying vec2 uv;
uniform sampler2D panorama;
uniform float aspect;
uniform float fieldOfView;
uniform float yaw;
uniform float pitch;
void main() {
  vec2 screen = (uv * 2.0 - 1.0) * tan(fieldOfView * 0.5);
  vec3 ray = normalize(vec3(screen.x * aspect, screen.y, -1.0));
  ray = vec3(ray.x, cos(pitch) * ray.y - sin(pitch) * ray.z,
                    sin(pitch) * ray.y + cos(pitch) * ray.z);
  ray = vec3(cos(yaw) * ray.x - sin(yaw) * ray.z, ray.y,
             sin(yaw) * ray.x + cos(yaw) * ray.z);
  vec2 source = vec2(atan(ray.x, -ray.z) / 6.28318530718 + 0.5,
                     acos(clamp(ray.y, -1.0, 1.0)) / 3.14159265359);
  gl_FragColor = texture2D(panorama, source);
}
`;
const ACTIVE = new WeakMap();

/**
 * Call after container is attached. Returns {ready: Promise<boolean>, cleanup, destroy, reset}.
 * Pass the current route AbortSignal so a route change cancels loading and frees GPU state.
 */
export function mountPanorama(container, image, { signal, onModeChange } = {}) {
  ACTIVE.get(container)?.destroy();
  const existingImage = container.querySelector('img.media');
  const existingHidden = existingImage?.hidden;
  let disposed = false;
  let ordinary = false;
  let readySettled = false;
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  const settle = (value) => { if (!readySettled) { readySettled = true; resolveReady(value); } };
  let gl = null;
  let program = null;
  let texture = null;
  let vertices = null;
  let frame = 0;
  let observer = null;
  let loaded = false;
  let dragging = null;
  let yaw = 0;
  let pitch = 0;
  let fov = 75;
  const cleanups = [];
  const wrapper = document.createElement('div');
  wrapper.className = 'panorama-viewer';
  wrapper.style.width = '100%';
  wrapper.style.minWidth = '0';
  wrapper.style.flex = '1 1 100%';
  const canvas = document.createElement('canvas');
  canvas.className = 'panorama-canvas';
  canvas.tabIndex = 0;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', '360°全景。拖动查看，滚轮或加减键缩放，方向键转向。');
  canvas.style.width = '100%';
  canvas.style.height = 'min(65vh, 560px)';
  canvas.style.minHeight = '240px';
  canvas.style.display = 'none';
  canvas.style.touchAction = 'none';
  canvas.style.cursor = 'grab';
  const toolbar = document.createElement('div');
  toolbar.className = 'panorama-toolbar';
  toolbar.hidden = true;
  const status = document.createElement('p');
  status.className = 'panorama-status muted';
  status.setAttribute('aria-live', 'polite');
  status.textContent = '正在准备全景视图…';
  const source = new Image();
  source.alt = String(image?.title || image?.filename || '全景图片').slice(0, 300);
  source.decoding = 'async';
  source.className = 'panorama-fallback';
  source.style.maxWidth = '100%';
  source.style.maxHeight = '75vh';
  source.style.objectFit = 'contain';

  function listen(target, name, handler, options) {
    target.addEventListener(name, handler, options);
    cleanups.push(() => target.removeEventListener(name, handler, options));
  }
  function releaseGraphics() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    observer?.disconnect();
    observer = null;
    if (gl) {
      if (texture) gl.deleteTexture(texture);
      if (vertices) gl.deleteBuffer(vertices);
      if (program) gl.deleteProgram(program);
    }
    texture = vertices = program = null;
    gl = null;
  }
  function destroy() {
    if (disposed) return;
    disposed = true;
    source.onload = source.onerror = null;
    source.removeAttribute('src');
    releaseGraphics();
    for (const cleanup of cleanups.splice(0)) cleanup();
    if (existingImage) existingImage.hidden = existingHidden;
    wrapper.remove();
    if (ACTIVE.get(container) === controller) ACTIVE.delete(container);
    settle(false);
  }
  function fallback(message = '当前设备无法启用全景视图，已显示普通图片。') {
    if (disposed || ordinary) return;
    ordinary = true;
    dragging = null;
    releaseGraphics();
    canvas.remove();
    toolbar.remove();
    if (existingImage) existingImage.hidden = existingHidden;
    else wrapper.prepend(source);
    status.textContent = message;
    onModeChange?.('image');
    settle(false);
  }
  function schedule() {
    if (!disposed && !ordinary && loaded && !frame) frame = requestAnimationFrame(draw);
  }
  function draw() {
    frame = 0;
    if (disposed || ordinary || !loaded || !gl || !program) return;
    if (!wrapper.isConnected) { destroy(); return; }
    const box = canvas.getBoundingClientRect();
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.min(2560, Math.round(box.width * scale)));
    const height = Math.max(1, Math.min(1600, Math.round(box.height * scale)));
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    gl.viewport(0, 0, width, height);
    gl.useProgram(program);
    gl.uniform1f(gl.getUniformLocation(program, 'aspect'), width / height);
    gl.uniform1f(gl.getUniformLocation(program, 'fieldOfView'), fov * Math.PI / 180);
    gl.uniform1f(gl.getUniformLocation(program, 'yaw'), yaw);
    gl.uniform1f(gl.getUniformLocation(program, 'pitch'), pitch);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  function move(horizontal = 0, vertical = 0, zoom = 0) {
    yaw = ((yaw + horizontal) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
    pitch = Math.max(-Math.PI * .49, Math.min(Math.PI * .49, pitch + vertical));
    fov = Math.max(30, Math.min(100, fov + zoom));
    schedule();
  }
  function reset() { yaw = pitch = 0; fov = 75; schedule(); }
  const controller = { ready, cleanup: destroy, destroy, reset };
  ACTIVE.set(container, controller);
  if (signal?.aborted) { destroy(); return controller; }
  if (signal) listen(signal, 'abort', destroy, { once: true });
  wrapper.append(canvas, toolbar, status);
  container.append(wrapper);

  let url;
  try {
    url = new URL(image?.url, location.href);
    if (url.origin !== location.origin || !['http:', 'https:'].includes(url.protocol)
        || url.username || url.password || !String(image?.mime || '').startsWith('image/')) throw new Error();
  } catch {
    status.textContent = '全景图片地址无效。';
    canvas.remove();
    toolbar.remove();
    settle(false);
    return controller;
  }
  try {
    gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error();
    const compile = (kind, text) => {
      const shader = gl.createShader(kind);
      if (!shader) throw new Error();
      gl.shaderSource(shader, text);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) { gl.deleteShader(shader); throw new Error(); }
      return shader;
    };
    const vertexShader = compile(gl.VERTEX_SHADER, VERTEX);
    let fragmentShader;
    try {
      fragmentShader = compile(gl.FRAGMENT_SHADER, FRAGMENT);
      program = gl.createProgram();
      if (!program) throw new Error();
      gl.attachShader(program, vertexShader);
      gl.attachShader(program, fragmentShader);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error();
    } finally {
      gl.deleteShader(vertexShader);
      if (fragmentShader) gl.deleteShader(fragmentShader);
    }
    vertices = gl.createBuffer();
    if (!vertices) throw new Error();
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.useProgram(program);
    const position = gl.getAttribLocation(program, 'position');
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    gl.uniform1i(gl.getUniformLocation(program, 'panorama'), 0);
  } catch { fallback(); }

  function button(text, label, action) {
    const control = document.createElement('button');
    control.type = 'button';
    control.className = 'button secondary small';
    control.textContent = text;
    control.setAttribute('aria-label', label);
    listen(control, 'click', action);
    toolbar.append(control);
  }
  if (!ordinary) {
    button('＋', '放大全景', () => move(0, 0, -8));
    button('−', '缩小全景', () => move(0, 0, 8));
    button('复位', '恢复初始视角', reset);
    button('普通图片', '切换为普通图片', () => fallback('已切换为普通图片。'));
    listen(canvas, 'pointerdown', (event) => {
      if (event.isPrimary === false || event.button !== 0) return;
      dragging = { id: event.pointerId, x: event.clientX, y: event.clientY };
      canvas.style.cursor = 'grabbing';
      canvas.focus({ preventScroll: true });
      try { canvas.setPointerCapture(event.pointerId); } catch {}
    });
    listen(canvas, 'pointermove', (event) => {
      if (!dragging || event.pointerId !== dragging.id) return;
      move(-(event.clientX - dragging.x) * .005, (event.clientY - dragging.y) * .005);
      dragging.x = event.clientX; dragging.y = event.clientY;
    });
    const endDrag = (event) => {
      if (!dragging || event.pointerId !== dragging.id) return;
      try { canvas.releasePointerCapture(event.pointerId); } catch {}
      dragging = null; canvas.style.cursor = 'grab';
    };
    listen(canvas, 'pointerup', endDrag);
    listen(canvas, 'pointercancel', endDrag);
    listen(canvas, 'lostpointercapture', endDrag);
    listen(canvas, 'wheel', (event) => { event.preventDefault(); move(0, 0, Math.sign(event.deltaY) * 5); }, { passive: false });
    listen(canvas, 'keydown', (event) => {
      const keys = { ArrowLeft: [-.12, 0, 0], ArrowRight: [.12, 0, 0], ArrowUp: [0, .12, 0], ArrowDown: [0, -.12, 0], '+': [0, 0, -5], '=': [0, 0, -5], '-': [0, 0, 5] };
      if (keys[event.key]) { event.preventDefault(); move(...keys[event.key]); }
      else if (event.key === 'Home') { event.preventDefault(); reset(); }
    });
    listen(canvas, 'webglcontextlost', (event) => { event.preventDefault(); fallback('全景视图已中断，已显示普通图片。'); });
    if (typeof ResizeObserver !== 'undefined') { observer = new ResizeObserver(schedule); observer.observe(canvas); }
    else listen(window, 'resize', schedule);
  }
  source.onload = () => {
    if (disposed || ordinary || !gl) return;
    if (!wrapper.isConnected) { destroy(); return; }
    const maximum = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    if (!source.naturalWidth || !source.naturalHeight || source.naturalWidth > maximum || source.naturalHeight > maximum) {
      fallback('图片尺寸超出当前设备的全景显示能力，已显示普通图片。'); return;
    }
    try {
      texture = gl.createTexture();
      if (!texture) throw new Error();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      if (gl.getError() !== gl.NO_ERROR) throw new Error();
      loaded = true;
      if (existingImage) existingImage.hidden = true;
      canvas.style.display = 'block';
      toolbar.hidden = false;
      status.textContent = '拖动查看全景；滚轮缩放，方向键转向。';
      onModeChange?.('panorama');
      settle(true);
      schedule();
    } catch { fallback(); }
  };
  source.onerror = () => {
    if (disposed) return;
    status.textContent = '图片暂时无法读取，请刷新后重试。';
    fallback('图片暂时无法读取，请刷新后重试。');
  };
  source.src = url.href;
  return controller;
}
