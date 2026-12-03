import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Page } from 'playwright';
import { PageStreamer, StreamOptions, parseInjectList } from '../src/index.js';

// --inject-css / --inject-js take a comma-separated LIST of files.
//
// A channel's own stylesheet and script already fill the one slot each container had, so
// anything layered on top - a seasonal overlay, say - had nowhere to go without copying the
// channel's files into a combined one. A list keeps each file single-sourced, and since
// every file is re-read on each load, changing what one of them says takes effect on the
// next page reload with no container restart.

const PAGE = path.resolve('demo/test-standard.html');

function files(contents: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inject-lists-'));
  const paths: Record<string, string> = {};
  for (const [name, body] of Object.entries(contents)) {
    paths[name] = path.join(dir, name);
    fs.writeFileSync(paths[name], body);
  }
  return { dir, paths };
}

function options(injectCss?: string, injectJs?: string): StreamOptions {
  return {
    url: PAGE, ingest: 'file.ts', width: 640, height: 360, fps: 30, preset: 'veryfast',
    videoBitrate: '1000k', audioBitrate: '128k', format: 'mpegts', extraFfmpeg: [],
    headless: true, fullscreen: false, appMode: false,
    reconnectAttempts: 0, reconnectInitialDelayMs: 1000, reconnectMaxDelayMs: 15000,
    healthIntervalSeconds: 0, autoRefreshSeconds: 0,
    suppressAutomationBanner: false, autoDismissInfobar: false, cropInfobar: 0,
    injectCss, injectJs, videoLoop: false,
  };
}

async function withPage(opts: StreamOptions, fn: (page: Page, streamer: PageStreamer) => Promise<void>) {
  const streamer = new PageStreamer(opts);
  (streamer as any).startUrl = new URL(`file://${PAGE}`).href;
  await streamer.launchBrowser();
  try {
    await fn((streamer as any).page as Page, streamer);
  } finally {
    await streamer.stop();
  }
}

const cssVar = (page: Page, name: string) =>
  page.evaluate(n => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);

async function order(page: Page) {
  await page.waitForFunction(() => (window as any).__order !== undefined, null, { timeout: 5000 })
    .catch(() => {});
  return page.evaluate(() => (window as any).__order ?? []);
}

test('every stylesheet in the list is applied, later files winning', async () => {
  const { dir, paths } = files({
    'a.css': ':root { --one: a; --shared: a; }',
    'b.css': ':root { --two: b; --shared: b; }',
  });
  try {
    await withPage(options(`${paths['a.css']},${paths['b.css']}`), async page => {
      await page.waitForFunction(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--two').trim() === 'b',
        null, { timeout: 5000 }).catch(() => {});
      assert.equal(await cssVar(page, '--one'), 'a');
      assert.equal(await cssVar(page, '--two'), 'b');
      assert.equal(await cssVar(page, '--shared'), 'b', 'the later file must win, as listed');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('every script in the list runs once, in the order listed', async () => {
  const { dir, paths } = files({
    'first.js': '(window.__order = window.__order || []).push("first");',
    'second.js': '(window.__order = window.__order || []).push("second");',
    'third.js': '(window.__order = window.__order || []).push("third");',
  });
  try {
    const list = ['first.js', 'second.js', 'third.js'].map(n => paths[n]).join(',');
    await withPage(options(undefined, list), async (page, streamer) => {
      assert.deepEqual(await order(page), ['first', 'second', 'third']);
      await streamer.refreshPage();
      assert.deepEqual(await order(page), ['first', 'second', 'third'],
        'a refresh must run the whole list again, once');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing file is skipped and the rest of the list still applies', async () => {
  const { dir, paths } = files({
    'present.js': '(window.__order = window.__order || []).push("present");',
    'present.css': ':root { --present: yes; }',
  });
  try {
    const gone = path.join(dir, 'gone');
    await withPage(
      options(`${gone}.css, ${paths['present.css']}`, `${gone}.js,${paths['present.js']}`),
      async page => {
        assert.deepEqual(await order(page), ['present']);
        assert.equal(await cssVar(page, '--present'), 'yes');
      });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a changed file in the list takes effect on the next refresh', async () => {
  const { dir, paths } = files({
    'channel.js': '(window.__order = window.__order || []).push("channel");',
    'season.js': '',
  });
  try {
    await withPage(options(undefined, `${paths['channel.js']},${paths['season.js']}`),
      async (page, streamer) => {
        assert.deepEqual(await order(page), ['channel']);
        fs.writeFileSync(paths['season.js'], '(window.__order = window.__order || []).push("season");');
        await streamer.refreshPage();
        assert.deepEqual(await order(page), ['channel', 'season']);
      });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseInjectList: a single path is a list of one; blanks and spacing are ignored', () => {
  assert.deepEqual(parseInjectList(undefined), []);
  assert.deepEqual(parseInjectList(''), []);
  assert.deepEqual(parseInjectList('/out/assets/a.css'), ['/out/assets/a.css']);
  assert.deepEqual(parseInjectList(' /a.js , /b.js,,/c.js '), ['/a.js', '/b.js', '/c.js']);
});
