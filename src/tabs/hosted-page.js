// The only page on this side is a viewer. It never receives browser credentials
// and it cannot choose a tab, a destination or a debugging command.
function hostedPage(win) {
  const doc = win.document;
  const screen = doc.querySelector('img');
  const input = doc.querySelector('textarea');
  const error = doc.querySelector('output');
  const enhanced = new URLSearchParams(win.location?.search).has('enhanced');
  const keys = new Map();
  const view = win.crypto.randomUUID();
  let composing = null;
  let width, height, failed = false, pending = 0, move = null, pressed = null;

  function fail(reason) {
    failed = true;
    if (reason) error.textContent = reason.message;
    error.hidden = false;
  }

  // One JPEG in flight. Only use a frame for input once it has decoded.
  async function refresh() {
    if (failed) return;
    if (doc.hidden || !win.innerWidth || !win.innerHeight) return win.setTimeout(refresh, 500);
    const w = Math.max(320, Math.min(2560, win.innerWidth));
    const h = Math.max(200, Math.min(1600, win.innerHeight));
    try {
      const data = await win.hosted.request({ type: 'frame', width: w, height: h, view });
      if (data === null) return win.setTimeout(refresh, 400);
      if (!data) return win.setTimeout(refresh, 100);
      screen.src = 'data:image/jpeg;base64,' + data;
      await screen.decode();
      width = w;
      height = h;
      win.setTimeout(refresh, 65);
    } catch (reason) { fail(reason); }
  }

  // Keep the paste ahead of subsequent typing and focus changes while a PNG
  // is being read. A late copy must never write after the viewer lost focus.
  let transfer, focus = 0;
  function notify(selector) {
    const notice = doc.querySelector(selector);
    notice.hidden = false;
    win.setTimeout(() => { notice.hidden = true; }, 4000);
  }

  function clipboard(task) {
    if (failed || !width) return;
    // A paste event during a copy still contains the previous clipboard.
    if (transfer) return notify('#clipboard-busy');
    transfer = task(focus).catch(() => notify('#clipboard-error')).finally(() => { transfer = null; });
  }

  function send(message) {
    // A stalled connection must not build an unbounded queue of keystrokes.
    if (failed || !width) return;
    if (pending >= 64) return fail(null);
    pending++;
    const deliver = () => win.hosted.request(message);
    return (transfer ? transfer.then(deliver) : deliver()).catch(fail).finally(() => pending--);
  }

  // The operating system positions the candidate window relative to this
  // local field. Its coordinates are viewer pixels, even for a scaled image.
  function anchor(x, y) {
    input.style.left = Math.max(0, Math.min(x, win.innerWidth - 16)) + 'px';
    input.style.top = Math.max(0, Math.min(y, win.innerHeight - 20)) + 'px';
  }

  const modifiers = e => Number(e.altKey) | (e.ctrlKey << 1) | (e.metaKey << 2) | (e.shiftKey << 3);
  function mouse(e, event) {
    if (!width || !win.innerWidth || !win.innerHeight) return;
    const moving = event === 'mouseMoved';
    const msg = { type: 'mouse', event, modifiers: modifiers(e), buttons: e.buttons & 7,
      button: moving || event === 'mouseWheel' ? 'none' : ['left', 'middle', 'right'][e.button],
      x: Math.max(0, Math.min(width - 1, Math.floor(e.clientX * width / win.innerWidth))),
      y: Math.max(0, Math.min(height - 1, Math.floor(e.clientY * height / win.innerHeight))),
      clickCount: Math.min(e.detail, 3) };
    if (!msg.button) return;
    if (moving) {
      if (!move) win.requestAnimationFrame(() => { if (move) send(move); move = null; });
      move = msg;
      return;
    }
    move = null;
    if (event === 'mousePressed') {
      // Finish conversion before the click changes the remote selection.
      if (composing) input.blur();
      anchor(e.clientX, e.clientY);
      input.focus();
      pressed = msg;
    } else if (event === 'mouseReleased') pressed = null;
    if (event === 'mouseWheel') {
      const delta = value => Math.max(-10000, Math.min(10000, Math.round(value)));
      send({ ...msg, deltaX: delta(e.deltaX), deltaY: delta(e.deltaY) });
    } else send(msg);
  }

  win.addEventListener('mousedown', e => { e.preventDefault(); mouse(e, 'mousePressed'); });
  win.addEventListener('mouseup', e => mouse(e, 'mouseReleased'));
  win.addEventListener('mousemove', e => mouse(e, 'mouseMoved'));
  win.addEventListener('wheel', e => mouse(e, 'mouseWheel'));
  win.addEventListener('contextmenu', e => e.preventDefault());

  win.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229 || e.key === 'Dead') return;
    // Windows can report AltGr as Ctrl + right Alt. The local layout has
    // already resolved the character, so never send its shortcut or paste it.
    const altGr = e.getModifierState?.('AltGraph') || (e.ctrlKey && e.altKey && keys.has('AltRight'));
    if (altGr && !e.metaKey && [...e.key].length === 1) {
      e.preventDefault();
      send({ type: 'text', text: e.key });
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      if (e.code === 'KeyV') {
        if (enhanced) input.focus();
        return;
      }
      if (enhanced && e.code === 'KeyC' && e.isTrusted) {
        e.preventDefault();
        if (!e.repeat) clipboard(async start => {
          const text = await win.hosted.request({ type: 'copy', shift: e.shiftKey });
          if (typeof text === 'string' && text && text.length <= 1024 * 1024 && start === focus && doc.hasFocus()) {
            await win.navigator.clipboard.writeText(text);
          }
        });
        return;
      }
    }
    e.preventDefault();
    const msg = { type: 'key', event: 'keyDown', key: e.key, code: e.code, keyCode: e.keyCode,
      modifiers: modifiers(e), repeat: e.repeat };
    keys.set(e.code, msg);
    send(msg);
  });
  win.addEventListener('keyup', e => {
    const msg = keys.get(e.code);
    if (msg) send({ ...msg, event: 'keyUp', modifiers: modifiers(e), repeat: false });
    keys.delete(e.code);
  });
  win.addEventListener('blur', () => {
    focus++;
    for (const msg of keys.values()) send({ ...msg, event: 'keyUp', modifiers: 0, repeat: false });
    keys.clear();
    if (composing) send({ type: 'composition', text: '' });
    composing = null;
    if (pressed) send({ ...pressed, event: 'mouseReleased', buttons: 0, modifiers: 0 });
    pressed = move = null;
  });

  // Keep the OS conversion UI local and mirror its uncommitted text in
  // Chromium. Only compositionend commits the result.
  input.addEventListener('compositionupdate', e => {
    if (!enhanced || !e.data) return;
    const first = !composing;
    const active = composing ??= {};
    const reply = send({ type: 'composition', text: e.data });
    if (first) reply?.then(point => {
      if (point && composing === active) anchor(point.x * win.innerWidth / width, point.y * win.innerHeight / height);
    });
  });
  input.addEventListener('compositionend', e => {
    if (e.data) send({ type: 'text', text: e.data });
    else if (composing) send({ type: 'composition', text: '' });
    composing = null;
  });
  input.addEventListener('input', e => { if (!e.isComposing) input.value = ''; });
  input.addEventListener('paste', e => {
    e.preventDefault();
    const text = e.clipboardData.getData('text/plain');
    if (!enhanced) {
      if (text) send({ type: 'text', text });
      return;
    }
    const image = Array.from(e.clipboardData.files).find(file => file.type === 'image/png');
    clipboard(async start => {
      if (image) {
        if (image.size > 8 * 1024 * 1024) throw new Error();
        const png = new win.Uint8Array(await image.arrayBuffer()).toBase64();
        if (start === focus) await win.hosted.request({ type: 'paste', png });
      } else if (text) {
        if (text.length > 1024 * 1024) throw new Error();
        await win.hosted.request({ type: 'paste', text });
      }
    });
  });
  refresh();
}

if (typeof module !== 'undefined') module.exports = { hostedPage };
else hostedPage(globalThis);
