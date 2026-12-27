'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { coreBinary, tempDir } = require('./support');
const { createAnalysisService } = require('../src/analysis-service');
const { TokenUsage } = require('../src/usage/token-usage');
const { localSource } = require('../src/usage/usage-sources');

const exe = coreBinary();

const line = (value) => JSON.stringify(value) + '\n';
const filler = line({ type: 'tool_result', content: 'private'.repeat(40000) });

function logs(t) {
  const home = tempDir(t);
  const source = localSource({ env: {}, home });
  const [claude, codex] = source.dirs;
  fs.mkdirSync(claude, { recursive: true });
  fs.mkdirSync(codex, { recursive: true });
  const now = Date.now();
  const worktree = path.join(home, 'alternate');
  const options = {
    sources: () => [source], now: () => now, worktrees: async () => [{ folder: worktree, branch: 'feat/test' }],
  };
  return {
    options, source, worktree, timestamp: new Date(now).toISOString(),
    transcript: path.join(claude, 'log.jsonl'), rollout: path.join(codex, 'rollout-test.jsonl'),
  };
}

test('the core and JS count the same calls, worktrees and fix rounds across partial lines and restarts',
  { skip: !exe && 'native/core is not built' }, async (t) => {
    const { options, worktree, timestamp, transcript, rollout } = logs(t);
    const service = createAnalysisService({ exe });
    t.after(() => service.stop());
    const results = [];
    async function analyze(op, fields, signal, onRange) {
      const result = await service.analyze(op, fields, signal, onRange);
      if (result.records.some(Array.isArray)) {
        const input = fs.readFileSync(fields.file).subarray(fields.start, fields.start + result.bytes);
        assert.equal(result.checksum, require('node:zlib').crc32(input));
      }
      results.push(structuredClone(result));
      return result;
    }
    const accelerated = { ...options, analyze, dataDir: tempDir(t) };
    const baseline = { ...options, dataDir: tempDir(t) };
    const assistant = { type: 'assistant', timestamp, cwd: '/start', gitBranch: 'main', message: {
      id: 'a', model: 'm', usage: { input_tokens: 5, output_tokens: 6 }, stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'private' }],
    } };
    const tool = { ...assistant, message: { ...assistant.message, content: [
      { type: 'tool_use', input: { path: worktree, command: 'private' } },
    ] } };
    const prompt = { type: 'user', origin: { kind: 'human' }, timestamp, uuid: 'u', message: { content: 'private' } };
    const call = line({ type: 'event_msg', timestamp, payload: { type: 'token_count', info: {
      total_token_usage: { total_tokens: 20 }, last_token_usage: { input_tokens: 12, cached_input_tokens: 2, output_tokens: 8 },
    } } });
    fs.writeFileSync(transcript, filler + line(assistant) + line(tool) + line(prompt).slice(0, 10));
    fs.writeFileSync(rollout, filler + line({ type: 'session_meta', payload: { cwd: '/start', git: { branch: 'main' }, instructions: 'private' } })
      + line({ type: 'turn_context', payload: { model: 'codex' } }) + line({ type: 'response_item',
        payload: { type: 'function_call', arguments: JSON.stringify({ workdir: worktree, cmd: 'private' }) } }) + call + call
      + line({ type: 'event_msg', payload: { type: 'task_complete' } }));
    for (let i = 0; i < 2; i++) {
      const js = new TokenUsage(baseline);
      const native = new TokenUsage(accelerated);
      assert.equal(await js.scan(), true);
      assert.equal(await native.scan(), true);
      assert.deepEqual(native.state, js.state);
      assert.ok(JSON.stringify(native.state.days).includes('feat/test'));
      assert.equal(results.length, (i + 1) * 2);
      if (i === 0) {
        fs.appendFileSync(transcript, line(prompt).slice(10) + filler);
        fs.appendFileSync(rollout, filler + call + line({ type: 'event_msg', timestamp, payload: { type: 'user_message', message: 'private' } }));
      } else {
        const rounds = JSON.stringify(native.state.rounds);
        assert.match(rounds, /"claude":1/);
        assert.match(rounds, /"codex":1/);
      }
    }
    assert.ok(!JSON.stringify(results).includes('private'));
    assert.ok(results.some(r => r.records.some(record => record.type === 'assistant')));
    assert.ok(results.some(r => r.records.some(record => record.payload?.type === 'token_count')));
  });

test('a smaller request after a large log returns only its own complete UTF-8 lines',
  { skip: !exe && 'native/core is not built' }, async (t) => {
    const { transcript, rollout } = logs(t);
    const service = createAnalysisService({ exe });
    t.after(service.stop);
    const first = filler + line({ type: 'assistant', message: { id: 'old', usage: { input_tokens: 7 } } });
    fs.writeFileSync(transcript, first);
    const large = await service.analyze('usage', { kind: 'claude', file: transcript, start: 0, end: Buffer.byteLength(first) });
    assert.equal(large.records[0].message.id, 'old');

    const prefix = Buffer.from(line({ type: 'session_meta', payload: { cwd: '前' } }));
    const context = { type: 'turn_context', timestamp: null, payload: { model: 'm', cwd: '日本語' } };
    const complete = Buffer.from(line(context));
    const partial = Buffer.from('次').subarray(0, 2);
    fs.writeFileSync(rollout, Buffer.concat([prefix, complete, partial, Buffer.from('\n')]));
    const fields = { kind: 'codex', file: rollout, start: prefix.length, end: prefix.length + complete.length + partial.length };
    const expected = { bytes: complete.length, records: [context] };
    assert.deepEqual(await service.analyze('usage', fields), expected);
    await assert.rejects(service.analyze('usage', { ...fields, end: fields.end + 1 }), { code: 'unsupported' });
    assert.deepEqual(await service.analyze('usage', fields), expected);
  });

test('failed analysis retries the same bytes in JS and never submits WSL paths', async (t) => {
  const { options, timestamp, transcript, source } = logs(t);
  fs.writeFileSync(transcript, filler + line({ type: 'assistant', timestamp, message: { id: 'a', model: 'm', usage: { input_tokens: 7 } } }));
  const requests = [];
  const usage = new TokenUsage({ ...options, dataDir: tempDir(t),
    analyze: async (op, fields) => { requests.push([op, fields]); throw new Error('unavailable'); },
  });
  assert.equal(await usage.scan(), true);
  assert.deepEqual(requests, [['usage', { kind: 'claude', file: transcript, start: 0, end: fs.statSync(transcript).size }]]);
  assert.equal(await usage.scan(), false);
  const remote = new TokenUsage({ ...options, sources: () => [{ ...source, id: 'wsl:test' }], dataDir: tempDir(t),
    analyze: async () => requests.push(null),
  });
  assert.equal(await remote.scan(), true);
  assert.deepEqual(remote.days(), usage.days());
  assert.equal(requests.length, 1);
});

test('opting out stops worker reads before any referenced lines are fetched', async (t) => {
  const { options, source, transcript } = logs(t);
  fs.writeFileSync(transcript, filler);
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const reads = [];
  const usage = new TokenUsage({
    ...options, dataDir: tempDir(t),
    sources: () => [{ ...source, read: async (...args) => { reads.push(args); return Buffer.from(filler); } }],
    analyze: async (_, fields, signal) => {
      started.resolve(signal);
      return pending.promise;
    },
  });
  const scan = usage.scan();
  const signal = await started.promise;
  usage.stop();
  pending.resolve({ bytes: filler.length, records: [[0, filler.length - 1]] });
  assert.equal(await scan, false);
  assert.equal(signal.aborted, true);
  assert.deepEqual(reads, []);
  assert.equal(usage.state.sources.local.files[transcript].offset, 0);
  assert.equal(usage.state.sources.local.readAt, undefined);
});

test('a cancelled request never reaches the worker or interrupts the next scan', { skip: !exe }, async (t) => {
  const { transcript } = logs(t);
  fs.writeFileSync(transcript, filler);
  const service = createAnalysisService({ exe });
  t.after(service.stop);
  const fields = { kind: 'claude', file: transcript, start: 0, end: filler.length };
  const controller = new AbortController();
  const request = service.analyze('usage', fields, controller.signal);
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  assert.deepEqual(await service.analyze('usage', fields), { bytes: filler.length, records: [] });
});

test('dense local chunks stay in JS after the worker samples the file', { skip: !exe }, async (t) => {
  const { options, transcript, timestamp } = logs(t);
  const block = line({ type: 'assistant', timestamp, message: { id: 'a', model: 'm', usage: { input_tokens: 4 } } });
  fs.writeFileSync(transcript, block.repeat(3000));
  const service = createAnalysisService({ exe });
  t.after(service.stop);
  const requests = [];
  const usage = new TokenUsage({ ...options, dataDir: tempDir(t), analyze: async (op, fields) => {
    const result = await service.analyze(op, fields);
    requests.push(result);
    return result;
  } });
  assert.equal(await usage.scan(), true);
  assert.deepEqual(requests, [{ dense: true }]);
});

test('a same-length log rewrite cannot mix new metadata with the original buffer', async (t) => {
  const { options, timestamp, transcript } = logs(t);
  const original = filler + line({ type: 'assistant', timestamp, message: { id: 'a', model: 'm', usage: { input_tokens: 7 } } });
  fs.writeFileSync(transcript, original);
  let requested = false;
  const usage = new TokenUsage({
    ...options, dataDir: tempDir(t),
    analyze: async (_, fields, signal, onRange) => {
      onRange();
      requested = true;
      return { bytes: Buffer.byteLength(original), checksum: require('node:zlib').crc32(original.replace('private', 'changed')), records: [[0, Buffer.byteLength(filler) - 1]] };
    },
  });
  assert.equal(await usage.scan(), true);
  assert.equal(requested, true);
  assert.equal(await usage.scan(), false);
});

test('usage-only chunks reach the counters without a JS file read and resume at a complete line',
  { skip: !exe && 'native/core is not built' }, async (t) => {
    const { options, source, timestamp, transcript } = logs(t);
    const service = createAnalysisService({ exe });
    t.after(service.stop);
    const reads = [];
    const local = { ...source, read: (...args) => {
      reads.push(args.slice(1, 3));
      return source.read(...args);
    } };
    const usage = new TokenUsage({ ...options, sources: () => [local], dataDir: tempDir(t), analyze: service.analyze });
    const event = line({ type: 'assistant', timestamp, message: { id: 'first', model: 'm', usage: { input_tokens: 17 } } });
    const size = Buffer.byteLength(filler + event);
    fs.writeFileSync(transcript, filler + event + '{"type"');
    assert.equal(await usage.scan(), true);
    assert.equal(usage.state.sources.local.files[transcript].offset, size);
    assert.deepEqual(reads, [[size, size + 7]]);
    assert.deepEqual(Object.values(usage.days())[0][''][''].claude.m, [17, 0, 0, 0, 1]);
  });

test('a cold scan starts the worker only above one chunk of eligible unread local data', async (t) => {
  const { options, transcript, rollout } = logs(t);
  const half = 4 * 1024 * 1024;
  const block = (size) => ' '.repeat(size - 1) + '\n';
  fs.writeFileSync(transcript, block(half));
  fs.writeFileSync(rollout, block(half));
  let running = false;
  const requests = [];
  const usage = new TokenUsage({
    ...options, dataDir: tempDir(t), isAnalysisRunning: () => running,
    analyze: async (_, { start, end }) => {
      requests.push([start, end]);
      return { bytes: end - start, records: [] };
    },
  });
  await usage.scan();
  assert.deepEqual(requests, []);
  fs.appendFileSync(transcript, block(half + 1));
  fs.appendFileSync(rollout, block(half));
  await usage.scan();
  assert.deepEqual(requests, [[half, 2 * half + 1], [half, 2 * half]]);
  fs.appendFileSync(transcript, filler);
  await usage.scan();
  assert.equal(requests.length, 2);
  running = true;
  fs.writeFileSync(rollout, filler);
  await usage.scan();
  assert.deepEqual(requests[2], [0, filler.length]);
});

test('the worker signals the first range once, including after a split UTF-8 sample', { skip: !exe }, async (t) => {
  const { transcript } = logs(t);
  const service = createAnalysisService({ exe });
  t.after(service.stop);
  assert.equal(service.isRunning(), false);
  const prompt = line({ type: 'user', origin: { kind: 'human' }, message: { content: 'private' } });
  const split = ' '.repeat(128 * 1024 - 1) + '次\n';
  for (const prefix of ['', split]) {
    const content = prefix + prompt + filler + prompt;
    fs.writeFileSync(transcript, content);
    const fields = { kind: 'claude', file: transcript, start: 0, end: Buffer.byteLength(content) };
    let calls = 0;
    const result = await service.analyze('usage', fields, undefined, () => calls++);
    assert.equal(calls, 1);
    assert.equal(service.isRunning(), true);
    assert.equal(result.records.length, 2);
    assert.equal(result.records[0][0], Buffer.byteLength(prefix));
    assert.equal(result.checksum, require('node:zlib').crc32(content));
  }
});

test('a range hint starts one read before the reply and checks only complete lines', async (t) => {
  const { options, source, timestamp, transcript } = logs(t);
  const event = line({ type: 'assistant', timestamp, message: { id: 'a', model: 'm', usage: { input_tokens: 7 } } });
  const complete = Buffer.from(event + filler);
  const bytes = Buffer.concat([complete, Buffer.from('次').subarray(0, 2)]);
  fs.writeFileSync(transcript, bytes);
  let reads = 0;
  let early = false;
  const local = { ...source, read: async (...args) => { reads++; return source.read(...args); } };
  const usage = new TokenUsage({
    ...options, sources: () => [local], dataDir: tempDir(t),
    analyze: async (_, fields, signal, onRange) => {
      onRange();
      onRange();
      early = reads === 1;
      return { bytes: complete.length, checksum: require('node:zlib').crc32(complete), records: [[0, event.length - 1]] };
    },
  });
  assert.equal(await usage.scan(), true);
  assert.equal(early, true);
  assert.equal(reads, 2, 'one reread plus the incomplete tail');
  assert.equal(usage.state.sources.local.files[transcript].offset, complete.length);
  assert.deepEqual(Object.values(usage.days())[0][''][''].claude.m, [7, 0, 0, 0, 1]);
});

test('stopping during a range read leaves the saved cursor at the previous complete line', async (t) => {
  const { options, source, timestamp, transcript } = logs(t);
  const event = line({ type: 'assistant', timestamp, message: { id: 'a', model: 'm', usage: { input_tokens: 7 } } });
  fs.writeFileSync(transcript, event);
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const local = { ...source, read: (...args) => {
    if (args[1] === 0) return source.read(...args);
    started.resolve(args[3]);
    return pending.promise;
  } };
  const dataDir = tempDir(t);
  const usage = new TokenUsage({
    ...options, dataDir, sources: () => [local],
    analyze: async (_, fields, signal, onRange) => {
      onRange();
      return { bytes: filler.length, records: [[0, filler.length - 1]], checksum: require('node:zlib').crc32(filler) };
    },
  });
  assert.equal(await usage.scan(), true);
  fs.appendFileSync(transcript, filler);
  const scan = usage.scan();
  const signal = await started.promise;
  usage.stop();
  pending.resolve(Buffer.from(filler));
  assert.equal(await scan, false);
  assert.equal(signal.aborted, true);
  const restarted = new TokenUsage({ ...options, dataDir });
  assert.equal(restarted.state.sources.local.files[transcript].offset, event.length);
  assert.equal(usage.state.sources.local.files[transcript].offset, event.length);
});

test('a failed early read falls back to JS without losing a call', async (t) => {
  const { options, source, timestamp, transcript } = logs(t);
  const event = line({ type: 'assistant', timestamp, message: { id: 'a', model: 'm', usage: { input_tokens: 7 } } });
  fs.writeFileSync(transcript, event + filler);
  let reads = 0;
  const local = { ...source, read: async (...args) => {
    if (++reads === 1) throw new Error('interrupted');
    return source.read(...args);
  } };
  const usage = new TokenUsage({
    ...options, sources: () => [local], dataDir: tempDir(t),
    analyze: async (_, fields, signal, onRange) => {
      onRange();
      await new Promise((resolve) => setImmediate(resolve));
      return { bytes: fields.end, records: [[0, event.length - 1]], checksum: require('node:zlib').crc32(event + filler) };
    },
  });
  assert.equal(await usage.scan(), true);
  assert.equal(reads, 2);
  assert.deepEqual(Object.values(usage.days())[0][''][''].claude.m, [7, 0, 0, 0, 1]);
  assert.equal(await usage.scan(), false);
});
