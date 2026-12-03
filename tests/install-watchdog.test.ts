import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

// install-watchdog.sh writes the LaunchAgent plist from a heredoc. On 2026-12-03 a deploy
// log showed `launchctl kickstart`'s usage text in the middle of "[3/4] Writing the
// LaunchAgent": the heredoc was unquoted, so a command quoted in backticks inside an XML
// comment was EXECUTED at install time, and its output replaced the comment text. These run
// the real installer against a throwaway HOME, with a stub launchctl that records each call.

function install() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'install-watchdog-'));
  const bin = path.join(home, 'bin');
  const calls = path.join(home, 'launchctl.calls');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'launchctl'), [
    '#!/bin/sh',
    `echo "$*" >> "${calls}"`,
    // `list` must show the label so the installer's verification step passes.
    'if [ "$1" = list ]; then echo "-\t0\tedu.princeton.orfe.page-stream.watchdog"; fi',
    'exit 0',
  ].join('\n'), { mode: 0o755 });
  // An existing env file, so the installer proceeds rather than stopping to ask for one.
  fs.writeFileSync(path.join(home, '.page-stream-watchdog.env'),
    'HEALTHCHECKS_STACK_URL=https://hc-ping.example.invalid/synthetic\n', { mode: 0o600 });
  const run = spawnSync('bash', ['scripts/install-watchdog.sh', '--interval', '300'], {
    env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
    encoding: 'utf8',
  });
  const plist = path.join(home, 'Library', 'LaunchAgents',
    'edu.princeton.orfe.page-stream.watchdog.plist');
  return {
    run, home,
    calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [],
    plist: fs.existsSync(plist) ? fs.readFileSync(plist, 'utf8') : '',
  };
}

test('writing the plist runs no command', () => {
  const { run, calls, home } = install();
  try {
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(calls.filter(c => c.startsWith('kickstart')), [],
      'launchctl kickstart ran while the plist was being written');
    assert.doesNotMatch(run.stdout + run.stderr, /Usage: launchctl/);
    // The only launchctl calls are the ones the installer makes on purpose.
    assert.deepEqual(calls.map(c => c.split(' ')[0]), ['bootout', 'bootstrap', 'list']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the plist keeps its comments verbatim and still gets its values', () => {
  const { plist, home } = install();
  try {
    assert.match(plist, /a plain `launchctl kickstart` behaves identically/);
    // Values that ARE meant to be filled in still are.
    assert.match(plist, /<key>StartInterval<\/key><integer>300<\/integer>/);
    assert.match(plist, new RegExp(`<string>${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.homebrew/bin:`));
    assert.match(plist, /\. "[^"]+\/\.page-stream-watchdog\.env"/);
    assert.doesNotMatch(plist, /\$\{[A-Z_]+\}/, 'an unexpanded ${VAR} reached the plist');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
