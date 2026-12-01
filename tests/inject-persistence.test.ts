import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import type { Page } from 'playwright';
import { PageStreamer, StreamOptions } from '../src/index.js';

// --inject-css / --inject-js must survive navigations that page-stream did not start.
//
// On 2026-12-01 display-1 lost its network for ~90 minutes. Chromium showed its error page,
// then reloaded every capture by itself when the network returned. The custom CSS had been
// added once, after page-stream's own load, so every channel came back unstyled until a
// manual refresh. These tests drive a real headless Chromium through launchBrowser() and
// reload the page from INSIDE the page, the way Chromium's auto-reload and a page's own
// meta-refresh do.

const PAGE = path.resolve('demo/test-standard.html');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inject-persist-'));
  const css = path.join(dir, 'custom.css');
  const js = path.join(dir, 'custom.js');
  fs.writeFileSync(css, ':root { --page-stream-test: first; }');
  // Counts executions per document; window state resets on every load.
  fs.writeFileSync(js, 'window.__injectRuns = (window.__injectRuns || 0) + 1;');
  const opts: StreamOptions = {
    url: PAGE, ingest: 'file.ts', width: 640, height: 360, fps: 30, preset: 'veryfast',
    videoBitrate: '1000k', audioBitrate: '128k', format: 'mpegts', extraFfmpeg: [],
    headless: true, fullscreen: false, appMode: false,
    reconnectAttempts: 0, reconnectInitialDelayMs: 1000, reconnectMaxDelayMs: 15000,
    healthIntervalSeconds: 0, autoRefreshSeconds: 0,
    suppressAutomationBanner: false, autoDismissInfobar: false, cropInfobar: 0,
    injectCss: css, injectJs: js, videoLoop: false,
  };
  return { dir, css, opts };
}

async function launch(opts: StreamOptions, startUrl = new URL(`file://${PAGE}`).href) {
  const streamer = new PageStreamer(opts);
  // start() would also launch ffmpeg; the browser half is all these tests need.
  (streamer as any).startUrl = startUrl;
  await streamer.launchBrowser();
  return { streamer, page: (streamer as any).page as Page };
}

async function state(page: Page) {
  // Injection follows domcontentloaded asynchronously; poll rather than sleep.
  await page.waitForFunction(() => (window as any).__injectRuns !== undefined, null, { timeout: 5000 })
    .catch(() => {});
  return page.evaluate(() => ({
    css: getComputedStyle(document.documentElement).getPropertyValue('--page-stream-test').trim(),
    runs: (window as any).__injectRuns ?? 0,
    styleTags: [...document.querySelectorAll('style')]
      .filter(s => s.textContent?.includes('--page-stream-test')).length,
  }));
}

async function selfReload(page: Page) {
  await Promise.all([
    page.waitForEvent('domcontentloaded'),
    page.evaluate(() => location.reload()),
  ]);
}

test('custom CSS and JS are applied on the initial load', async () => {
  const { dir, opts } = setup();
  const { streamer, page } = await launch(opts);
  try {
    assert.deepEqual(await state(page), { css: 'first', runs: 1, styleTags: 1 });
  } finally {
    await streamer.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('custom CSS and JS survive a reload the page starts itself', async () => {
  const { dir, opts } = setup();
  const { streamer, page } = await launch(opts);
  try {
    await selfReload(page);
    assert.deepEqual(await state(page), { css: 'first', runs: 1, styleTags: 1 },
      'a reload page-stream did not start must still carry the channel CSS and JS');
    await selfReload(page);
    assert.deepEqual(await state(page), { css: 'first', runs: 1, styleTags: 1 });
  } finally {
    await streamer.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refreshPage injects exactly once and re-reads the CSS file', async () => {
  const { dir, css, opts } = setup();
  const { streamer, page } = await launch(opts);
  try {
    // A deploy changes the stylesheet; the refresh workflow must pick it up without a restart.
    fs.writeFileSync(css, ':root { --page-stream-test: second; }');
    await streamer.refreshPage();
    assert.deepEqual(await state(page), { css: 'second', runs: 1, styleTags: 1 },
      'custom JS must not run twice in one document');
  } finally {
    await streamer.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('custom CSS and JS return after a network outage and Chromium error page', async () => {
  // The incident itself: an http page, the network drops, a reload lands on Chromium's error
  // page, and the network returns. Chromium's offline emulation exempts loopback, so the
  // outage is the server going away and coming back on the same port.
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', connection: 'close' })
      .end(fs.readFileSync(PAGE));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}/`;
  const { dir, opts } = setup();
  const { streamer, page } = await launch(opts, url);
  try {
    assert.equal((await state(page)).css, 'first');
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
    await page.reload().catch(() => {});
    // The error page commits after reload() rejects.
    await page.waitForURL(/^chrome-error:/, { timeout: 5000 });
    await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
    await Promise.all([
      page.waitForEvent('domcontentloaded'),
      page.evaluate(u => { location.href = u; }, url),
    ]);
    assert.deepEqual(await state(page), { css: 'first', runs: 1, styleTags: 1 });
  } finally {
    await streamer.stop();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
