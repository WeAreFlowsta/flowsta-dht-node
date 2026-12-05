// Asks the `flowsta` command-line tool to have the running Flowsta Vault
// sign a manifest. The tool finds the person's Vault, says which program is
// asking, and waits while the person reads the Vault's own summary and
// approves; no key is ever here. One connection serves every manifest:
// `flowsta connect`, once.
//
//   cargo install --git https://github.com/WeAreFlowsta/flowsta-rust-sdk flowsta-cli
//
// FLOWSTA_BIN names another copy of the tool.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The Vault's signature on `manifest` (its `signature` member, if any, is
 * not sent). Returns { signer, sig, statement }: the identity that signed,
 * the signature in base64, and the statement it covers.
 * `vaultUrl`, when given, pins the tool to that Vault's port.
 */
export function signWithVault(manifest, { vaultUrl } = {}) {
  const bin = process.env.FLOWSTA_BIN || 'flowsta';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowsta-manifest-'));
  try {
    const input = path.join(dir, 'manifest.json');
    const output = path.join(dir, 'signed.json');
    const { signature: _dropped, ...body } = manifest;
    fs.writeFileSync(input, JSON.stringify(body));
    const args = ['manifest', 'sign', input, '--out', output, '--json'];
    if (vaultUrl) {
      const port = Number(new URL(vaultUrl).port);
      if (!Number.isInteger(port) || port < 1) throw new Error(`--vault ${vaultUrl} names no port`);
      args.push('--vault-port', String(port));
    }
    // The tool's own words (what it is waiting for, why it was refused) go
    // straight to the person; its answer comes back on stdout.
    const run = spawnSync(bin, args, { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', timeout: 12 * 60 * 1000 });
    if (run.error?.code === 'ENOENT') {
      throw new Error(`the flowsta tool is not installed (looked for "${bin}"). Install it and connect it once:\n  cargo install --git https://github.com/WeAreFlowsta/flowsta-rust-sdk flowsta-cli\n  flowsta connect`);
    }
    if (run.error) throw new Error(`the flowsta tool did not finish: ${run.error.message}`);
    if (run.status !== 0) {
      let why = '';
      try { why = JSON.parse(run.stdout).error || ''; } catch { /* the tool already said why */ }
      throw new Error(`not signed${why ? `: ${why}` : ''}`);
    }
    const signed = JSON.parse(fs.readFileSync(output, 'utf8')).signature;
    if (!signed?.signer || !signed?.sig || !signed?.statement) throw new Error('the flowsta tool wrote no signature');
    return { signer: signed.signer, sig: signed.sig, statement: signed.statement };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
