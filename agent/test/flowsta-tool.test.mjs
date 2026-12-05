// The helper that asks the flowsta tool to sign: what it sends the tool,
// what it reads back, and what it says when the tool is missing or refuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signWithVault } from '../../tools/flowsta-tool.mjs';

/** A stand-in for the tool: a script that records its arguments and answers as told. */
function standIn(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowsta-standin-'));
  const file = path.join(dir, 'flowsta');
  fs.writeFileSync(file, `#!/usr/bin/env node\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nfs.writeFileSync(${JSON.stringify(path.join(dir, 'args.json'))}, JSON.stringify(args));\n${body}\n`, { mode: 0o755 });
  return { dir, file, args: () => JSON.parse(fs.readFileSync(path.join(dir, 'args.json'), 'utf8')) };
}
const withTool = (file, fn) => {
  const before = process.env.FLOWSTA_BIN;
  process.env.FLOWSTA_BIN = file;
  try { return fn(); } finally { if (before === undefined) delete process.env.FLOWSTA_BIN; else process.env.FLOWSTA_BIN = before; }
};
const SIGNS = `
const input = JSON.parse(fs.readFileSync(args[2], 'utf8'));
const out = args[args.indexOf('--out') + 1];
fs.writeFileSync(out, JSON.stringify({ ...input, signature: { signer: 'did:flowsta:uhCAkTest', sig: 'c2ln', statement: 'statement-for-' + input.channel + (input.signature ? '-SENT-A-SIGNATURE' : '') } }));
console.log(JSON.stringify({ ok: true }));`;

test('the manifest goes to the tool without its signature, and the signature comes back', () => {
  const tool = standIn(SIGNS);
  const signed = withTool(tool.file, () => signWithVault({ channel: 'staging', sequence: 3, signature: { signer: 'old' } }));
  assert.deepEqual(signed, { signer: 'did:flowsta:uhCAkTest', sig: 'c2ln', statement: 'statement-for-staging' });
  const args = tool.args();
  assert.deepEqual([args[0], args[1], args[3], args[5]], ['manifest', 'sign', '--out', '--json']);
  assert.ok(!fs.existsSync(path.dirname(args[2])), 'the working folder is removed');
});

test('a Vault address pins the tool to that port', () => {
  const tool = standIn(SIGNS);
  withTool(tool.file, () => signWithVault({ channel: 'staging' }, { vaultUrl: 'http://localhost:27778' }));
  assert.deepEqual(tool.args().slice(-2), ['--vault-port', '27778']);
  assert.throws(() => withTool(tool.file, () => signWithVault({ channel: 'staging' }, { vaultUrl: 'http://localhost' })), /names no port/);
});

test('a refusal is passed on in the tool\'s own words', () => {
  const tool = standIn(`console.log(JSON.stringify({ ok: false, error: 'Declined in Flowsta Vault. Nothing was signed.' })); process.exit(1);`);
  assert.throws(() => withTool(tool.file, () => signWithVault({ channel: 'staging' })), /not signed: Declined in Flowsta Vault/);
});

test('a tool that is not installed says how to install it', () => {
  assert.throws(() => withTool('/nonexistent/flowsta', () => signWithVault({ channel: 'staging' })), /not installed[\s\S]*cargo install[\s\S]*flowsta connect/);
});

test('a tool that writes no signature is an error, never an unsigned manifest', () => {
  const tool = standIn(`fs.writeFileSync(args[args.indexOf('--out') + 1], JSON.stringify({ channel: 'staging' }));`);
  assert.throws(() => withTool(tool.file, () => signWithVault({ channel: 'staging' })), /wrote no signature/);
});
