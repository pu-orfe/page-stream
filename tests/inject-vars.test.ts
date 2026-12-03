import { spawn } from 'child_process';
import test from 'node:test';
import { strict as assert } from 'assert';

function waitFor(pattern: RegExp, source: () => string, timeoutMs=3000, interval=50): Promise<string> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const data = source();
      if (pattern.test(data)) return resolve(data);
      if (Date.now() - start > timeoutMs) return reject(new Error('Timeout waiting for pattern '+pattern));
      setTimeout(tick, interval);
    };
    tick();
  });
}

test('entrypoint honors per-container INJECT_CSS/INJECT_JS env vars', async () => {
  const ep = spawn('bash', ['./scripts/entrypoint.sh','--ingest','srt://dummy?streamid=test'], {
    env: { ...process.env, PAGE_STREAM_TEST_MODE: '1', LIGHTWEIGHT_NOVNC: '1', STANDARD_1_INJECT_CSS: '/out/demo/assets/inject.css', STANDARD_1_INJECT_JS: '/out/demo/assets/inject.js' },
    stdio: ['ignore','pipe','pipe']
  });
  let stdout=''; let stderr='';
  ep.stdout.on('data', (d: any) => stdout += d.toString());
  ep.stderr.on('data', (d: any) => stderr += d.toString());
  const out = () => stderr + stdout;
  // Wait for the entrypoint to print the injected file paths (supports both
  // global INJECT_* phrasing and per-container FOUND ... Using ... phrasing).
  await waitFor(/\/out\/demo\/assets\/inject.css/, out, 3000);
  await waitFor(/\/out\/demo\/assets\/inject.js/, out, 3000);
  ep.kill();
  // Ensure the paths were printed; exact prefix varies between global and
  // per-container env handling, so assert on the path presence only.
  assert.match(out(), /\/out\/demo\/assets\/inject.css/);
  assert.match(out(), /\/out\/demo\/assets\/inject.js/);
});

test('entrypoint passes a comma-separated INJECT_JS list through as one argument', async () => {
  const list = '/out/assets/channel.js,/out/assets/holiday/standard-1.js,/out/assets/holiday-overlay.js';
  const ep = spawn('bash', ['./scripts/entrypoint.sh','--ingest','srt://dummy?streamid=test'], {
    env: { ...process.env, PAGE_STREAM_TEST_MODE: '1', LIGHTWEIGHT_NOVNC: '1', INJECT_JS: list },
    stdio: ['ignore','pipe','pipe']
  });
  let stdout=''; let stderr='';
  ep.stdout.on('data', (d: any) => stdout += d.toString());
  ep.stderr.on('data', (d: any) => stderr += d.toString());
  const out = () => stderr + stdout;
  try {
    await waitFor(/--inject-js \S+/, out, 3000);
  } finally {
    ep.kill();
  }
  // Split on whitespace or truncated at a comma, the engine would see one wrong path.
  // A plain substring match up to the line end: the whole list, and nothing after it.
  assert.ok(out().includes(`--inject-js ${list}\n`),
    `expected the whole list as one --inject-js value; got:\n${out()}`);
});
