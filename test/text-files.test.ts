import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { SessionStore } from '../src/core/store.js';
import { executeToolCall, type ToolCtx } from '../src/tools/index.js';
import type { ToolCall } from '../src/llm/types.js';

function fixture(t: TestContext): ToolCtx {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keel-text-files-'));
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const previousHome = process.env.KEEL_HOME;
  process.env.KEEL_HOME = path.join(root, 'home');
  t.after(() => {
    if (previousHome === undefined) delete process.env.KEEL_HOME;
    else process.env.KEEL_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const cfg = defaultConfig();
  const store = SessionStore.create({ cwd, model: cfg.router.main, interactive: false });
  return { cwd, cfg, store, interactive: false };
}

function call(name: string, input: Record<string, unknown>): ToolCall {
  return { id: name, type: 'function', function: { name, arguments: JSON.stringify(input) } };
}

const binaryFiles = [
  ['PNG', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('IHDR')])],
  ['invalid UTF-8', Buffer.from([0x49, 0x48, 0x44, 0x52, 0xff])],
  ['truncated UTF-8', Buffer.from([0x49, 0x48, 0x44, 0x52, 0xe9, 0xbe])],
  ['overlong UTF-8', Buffer.from([0x49, 0x48, 0x44, 0x52, 0xc0, 0xaf])],
  ['UTF-16', Buffer.from('IHDR', 'utf16le')],
  ['NUL after the first 8000 bytes', Buffer.concat([Buffer.from('IHDR'), Buffer.alloc(9000, 0x61), Buffer.from([0])])],
  ['invalid UTF-8 after the displayed lines', Buffer.concat([Buffer.from('IHDR\n'.repeat(2100)), Buffer.from([0xff])])],
] as const;

for (const [description, bytes] of binaryFiles) {
  for (const tool of ['read', 'edit']) {
    test(`${tool}: rejects ${description} without changing the file or checkpoints`, async (t) => {
      const ctx = fixture(t);
      const file = path.join(ctx.cwd, 'data.bin');
      fs.writeFileSync(file, bytes);
      const storeFiles = fs.readdirSync(ctx.store.dir);
      for (const replaceAll of [false, true]) {
        const result = await executeToolCall(call(tool, {
          path: 'data.bin', oldText: 'IHDR', newText: 'IHDR2', replaceAll, offset: 1, limit: 1,
        }), ctx);
        assert.equal(result.ok, false, result.output);
        assert.match(result.output, /二进制|UTF-8/);
        assert.match(result.output, /bash/);
        assert.equal(result.changes, undefined);
        assert.deepEqual(fs.readFileSync(file), bytes);
        assert.deepEqual(fs.readdirSync(ctx.cwd), ['data.bin']);
        assert.deepEqual(fs.readdirSync(ctx.store.dir), storeFiles);
      }
    });
  }
}

for (const [description, text] of [
  ['Unicode', 'IHDR 中文 🐉\r\nsecond line\r\n'],
  ['UTF-8 BOM', '\uFEFFIHDR\r\n'],
  ['literal replacement character', 'IHDR \uFFFD\n'],
  ['plain text with a binary extension', 'IHDR\n'],
] as const) {
  test(`read/edit: preserve ${description} and exact checkpoint bytes`, async (t) => {
    const ctx = fixture(t);
    const file = path.join(ctx.cwd, 'data.bin');
    const original = Buffer.from(text);
    fs.writeFileSync(file, original);
    const read = await executeToolCall(call('read', { path: 'data.bin', offset: 1, limit: 1 }), ctx);
    assert.equal(read.ok, true, read.output);
    assert.ok(read.output.startsWith(`1| ${text.split('\n')[0]}`), read.output);
    const edit = await executeToolCall(call('edit', { path: 'data.bin', oldText: 'IHDR', newText: 'header' }), ctx);
    assert.equal(edit.ok, true, edit.output);
    const expected = Buffer.from(text.replace('IHDR', 'header'));
    assert.deepEqual(fs.readFileSync(file), expected);
    assert.equal(edit.changes?.length, 1);
    const change = edit.changes?.[0];
    assert.ok(change?.before);
    assert.ok(change.after);
    assert.deepEqual(ctx.store.getBlob(change.before), original);
    assert.deepEqual(ctx.store.getBlob(change.after), expected);
  });
}

test('read/edit: empty files remain readable and a rejected file can be retried after replacement', async (t) => {
  const ctx = fixture(t);
  const file = path.join(ctx.cwd, 'data.txt');
  fs.writeFileSync(file, '');
  assert.equal((await executeToolCall(call('read', { path: 'data.txt' }), ctx)).ok, true);
  fs.writeFileSync(file, Buffer.from([0xff]));
  assert.equal((await executeToolCall(call('read', { path: 'data.txt' }), ctx)).ok, false);
  fs.writeFileSync(file, 'original');
  assert.equal((await executeToolCall(call('read', { path: 'data.txt' }), ctx)).ok, true);
  assert.equal((await executeToolCall(call('edit', { path: 'data.txt', oldText: 'original', newText: 'changed' }), ctx)).ok, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'changed');
});

test('grep: skips binary and invalid UTF-8 files while searching valid text', async (t) => {
  const ctx = fixture(t);
  for (const [index, [, bytes]] of binaryFiles.entries()) fs.writeFileSync(path.join(ctx.cwd, `binary-${index}`), bytes);
  fs.writeFileSync(path.join(ctx.cwd, 'valid.txt'), 'IHDR 中文\n');
  const result = await executeToolCall(call('grep', { pattern: 'IHDR' }), ctx);
  assert.equal(result.ok, true, result.output);
  assert.equal(result.output, 'valid.txt:1: IHDR 中文');
});
