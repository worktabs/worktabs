const assert = require('node:assert/strict');
const test = require('node:test');
const { NETWORK_FILTER, patternRegExp, requestHooks } = require('../src/network/request-hooks');

// A session that keeps the last listener of each event, as Electron does.
function fakeSession() {
  /** @type {Record<string, { filter: any, listener: Function }>} */
  const listeners = {};
  const calls = { onBeforeRequest: 0, onBeforeSendHeaders: 0, onHeadersReceived: 0 };
  const webRequest = Object.fromEntries(Object.keys(calls).map(name => [name, (filter, listener) => {
    calls[name]++;
    listeners[name] = { filter, listener };
  }]));
  // Answers synchronously when every handler does: the result is the callback's argument.
  const fire = (name, details) => {
    let answer;
    listeners[name].listener(details, (result) => { answer = result; });
    return answer;
  };
  const fireAsync = (name, details) => new Promise(resolve => listeners[name].listener(details, resolve));
  return { session: { webRequest }, listeners, calls, fire, fireAsync };
}

test('URL patterns follow webRequest filters: any network scheme, subdomains, any port without one', () => {
  const matches = (pattern, url) => patternRegExp(pattern).test(url);
  assert.ok(matches('http://*/*', 'http://example.com/a?b'));
  assert.ok(!matches('http://*/*', 'https://example.com/'));
  for (const url of ['http://a.test/', 'https://a.test/', 'ws://a.test/', 'wss://a.test/']) assert.ok(matches('*://a.test/*', url));
  assert.ok(!matches('*://a.test/*', 'file://a.test/'));
  assert.ok(matches('http://127.0.0.1/*', 'http://127.0.0.1:5001/page'));
  assert.ok(matches('http://127.0.0.1/*', 'http://127.0.0.1/'));
  assert.ok(!matches('http://127.0.0.1/*', 'http://127.0.0.10/'));
  assert.ok(matches('http://*.localhost/*', 'http://abc.localhost:5001/x'));
  assert.ok(matches('http://*.localhost/*', 'http://localhost/x'));
  assert.ok(!matches('http://*.localhost/*', 'http://evil-localhost/x'));
  assert.ok(matches('http://localhost:8080/*', 'http://localhost:8080/x'));
  assert.ok(!matches('http://localhost:8080/*', 'http://localhost:8081/x'));
  assert.ok(matches('http://a.test/out/*/pre', 'http://a.test/out/vs/pre'));
  assert.ok(!matches('http://a.test/out/*/pre', 'http://a.test/out/vs/pre/more'));
  assert.ok(matches('HTTP://A.TEST/*', 'http://a.test/'));
  assert.throws(() => patternRegExp('a.test/*'), /Invalid URL pattern/);
});

test('one listener of each event serves every handler of the session', () => {
  const { session, listeners, calls } = fakeSession();
  const hooks = requestHooks(session);
  assert.equal(requestHooks(session), hooks);
  hooks.add('beforeRequest', { urls: ['http://a.test/*'] }, () => {});
  hooks.add('beforeRequest', { urls: ['https://b.test/*'] }, () => {});
  hooks.add('beforeSendHeaders', { urls: ['http://*/*'] }, () => {});
  assert.deepEqual(calls, { onBeforeRequest: 1, onBeforeSendHeaders: 1, onHeadersReceived: 0 });
  assert.equal(listeners.onBeforeRequest.filter, NETWORK_FILTER);
  assert.throws(() => hooks.add(/** @type {any} */ ('completed'), { urls: ['http://*/*'] }, () => {}), /Unknown webRequest event/);
});

test('handlers run by order, then as added; the first cancel stops the request and the rest', () => {
  const { session, fire } = fakeSession();
  const hooks = requestHooks(session);
  const seen = [];
  hooks.add('beforeRequest', NETWORK_FILTER, () => { seen.push('late'); }, { order: 5 });
  hooks.add('beforeRequest', NETWORK_FILTER, () => { seen.push('first'); });
  hooks.add('beforeRequest', NETWORK_FILTER, (details) => { seen.push('outbound'); return details.url.includes('deny') ? { cancel: true } : undefined; }, { order: -100 });
  hooks.add('beforeRequest', NETWORK_FILTER, () => { seen.push('second'); return {}; });
  assert.deepEqual(fire('onBeforeRequest', { url: 'http://a.test/' }), {});
  assert.deepEqual(seen, ['outbound', 'first', 'second', 'late']);
  seen.length = 0;
  assert.deepEqual(fire('onBeforeRequest', { url: 'http://a.test/deny' }), { cancel: true });
  assert.deepEqual(seen, ['outbound']);
});

test('header handlers see the headers the earlier ones set, and only matching handlers run', () => {
  const { session, fire } = fakeSession();
  const hooks = requestHooks(session);
  hooks.add('beforeSendHeaders', NETWORK_FILTER, (details) => ({ requestHeaders: { ...details.requestHeaders, A: '1' } }));
  hooks.add('beforeSendHeaders', { urls: ['http://*.localhost/*'] }, (details) => ({ requestHeaders: { ...details.requestHeaders, B: details.requestHeaders.A } }));
  hooks.add('beforeSendHeaders', NETWORK_FILTER, () => undefined);
  assert.deepEqual(fire('onBeforeSendHeaders', { url: 'http://x.localhost/', requestHeaders: { C: '0' } }), { requestHeaders: { C: '0', A: '1', B: '1' } });
  assert.deepEqual(fire('onBeforeSendHeaders', { url: 'https://example.com/', requestHeaders: {} }), { requestHeaders: { A: '1' } });
  hooks.add('headersReceived', { urls: ['http://127.0.0.1/*'] }, (details) => ({ responseHeaders: { ...details.responseHeaders, X: ['y'] } }));
  assert.deepEqual(fire('onHeadersReceived', { url: 'http://127.0.0.1:1/', responseHeaders: {} }), { responseHeaders: { X: ['y'] } });
  assert.deepEqual(fire('onHeadersReceived', { url: 'http://example.com/', responseHeaders: {} }), {});
  // A request handler's headers are not for onBeforeRequest.
  hooks.add('beforeRequest', NETWORK_FILTER, () => (/** @type {any} */ ({ requestHeaders: { Z: '1' } })));
  assert.deepEqual(fire('onBeforeRequest', { url: 'http://a.test/' }), {});
});

test('a handler that waits is awaited, and one that fails cancels the request', async () => {
  const { session, fire, fireAsync } = fakeSession();
  const hooks = requestHooks(session);
  const seen = [];
  hooks.add('beforeRequest', NETWORK_FILTER, async (details) => {
    seen.push('async');
    return details.url.includes('slow-deny') ? { cancel: true } : undefined;
  });
  hooks.add('beforeRequest', NETWORK_FILTER, (details) => {
    seen.push('after');
    if (details.url.includes('throw')) throw new Error('broken');
    if (details.url.includes('reject')) return Promise.reject(new Error('broken'));
    return undefined;
  });
  // Not answered within the call: the first handler waits.
  assert.equal(fire('onBeforeRequest', { url: 'http://a.test/' }), undefined);
  assert.deepEqual(await fireAsync('onBeforeRequest', { url: 'http://a.test/' }), {});
  assert.deepEqual(await fireAsync('onBeforeRequest', { url: 'http://a.test/slow-deny' }), { cancel: true });
  assert.deepEqual(await fireAsync('onBeforeRequest', { url: 'http://a.test/throw' }), { cancel: true });
  assert.deepEqual(await fireAsync('onBeforeRequest', { url: 'http://a.test/reject' }), { cancel: true });
  assert.ok(seen.length >= 6);
});

test('a removed handler is no longer asked', () => {
  const { session, fire } = fakeSession();
  const hooks = requestHooks(session);
  const remove = hooks.add('beforeRequest', NETWORK_FILTER, () => ({ cancel: true }));
  assert.deepEqual(fire('onBeforeRequest', { url: 'http://a.test/' }), { cancel: true });
  remove();
  remove();
  assert.deepEqual(fire('onBeforeRequest', { url: 'http://a.test/' }), {});
});

test('the ends of requests reach every listener through one registration per event', () => {
  const listeners = {};
  const calls = { onCompleted: 0, onErrorOccurred: 0 };
  const webRequest = Object.fromEntries(Object.keys(calls).map(name => [name, (filter, listener) => {
    calls[name]++;
    listeners[name] = { filter, listener };
  }]));
  const hooks = requestHooks({ webRequest });
  const heard = [];
  hooks.listen('completed', () => { throw new Error('broken'); });
  const stop = hooks.listen('completed', (details) => heard.push(['a', details.id]));
  hooks.listen('errorOccurred', (details) => heard.push(['error', details.error]));
  assert.equal(calls.onCompleted, 1);
  assert.equal(calls.onErrorOccurred, 1);
  listeners.onCompleted.listener({ id: 1, url: 'https://a.test/' });
  listeners.onErrorOccurred.listener({ id: 2, url: 'https://a.test/', error: 'net::ERR_ABORTED' });
  stop();
  listeners.onCompleted.listener({ id: 3, url: 'https://a.test/' });
  assert.deepEqual(heard, [['a', 1], ['error', 'net::ERR_ABORTED']]);
  assert.throws(() => hooks.listen('beforeRequest', () => {}), /Unknown/);
});
