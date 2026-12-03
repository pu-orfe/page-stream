#!/usr/bin/env node
/// <reference types="node" />
// Node and CLI imports
import { Command } from 'commander';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import { chromium, Browser, Page, BrowserContext } from 'playwright';
import os from 'node:os';

export interface StreamOptions {
  url: string;
  ingest: string; // e.g. srt://host:port?streamid=... or rtmp://...
  width: number;
  height: number;
  fps: number;
  preset: string;
  videoBitrate: string;
  audioBitrate: string;
  format: string; // container format, e.g. mpegts, flv
  extraFfmpeg: string[];
  headless: boolean;
  fullscreen: boolean; // launch chromium fullscreen (hide window chrome)
  appMode: boolean; // use Chromium --app= (minimal UI, no address bar)
  reconnectAttempts: number; // 0 = infinite
  reconnectInitialDelayMs: number;
  reconnectMaxDelayMs: number;
  healthIntervalSeconds: number; // 0 = disabled
  autoRefreshSeconds: number; // 0 = disabled
  suppressAutomationBanner: boolean; // hide "controlled by automated test software" message
  autoDismissInfobar: boolean; // attempt to close top automation infobar via xdotool (best effort)
  cropInfobar: number; // if >0, crop this many pixels from top of capture to hide infobar
  injectCss?: string; // CSS file(s) to inject into the page; comma-separated, applied in order
  injectJs?: string; // JS file(s) to inject into the page; comma-separated, run in order
  videoFile?: string; // path to video file for direct streaming (bypasses browser)
  videoLoop: boolean; // loop video file continuously
  overlayLeft?: string; // path to image overlay in lower left corner
  overlayRight?: string; // path to image overlay in lower right corner
  citeText?: string; // citation text to overlay along bottom center
  fallbackDemoPage?: boolean; // stream the bundled demo page if a local --url is missing
  drawMouse?: boolean; // draw mouse pointer in video capture (default: false)
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEMO_PAGE = path.join(__dirname, '..', 'demo', 'index.html');

export interface ResolvedTarget {
  navigateUrl: string; // what Chromium is pointed at
  localPath?: string; // the file backing it, when the target is not a remote page
}

/**
 * Resolve a --url value into something Chromium can navigate to.
 *
 * Accepts a remote URL, a `file://` URL, or a filesystem path - each with an optional
 * query string and fragment. The query is preserved: pages use it to configure
 * themselves (`?channel=...`, `?debug=1`), so silently dropping it changes what gets
 * streamed.
 */
export function resolveTarget(target: string): ResolvedTarget {
  if (/^https?:/i.test(target)) return { navigateUrl: target };

  if (/^file:\/\//i.test(target)) {
    // fileURLToPath ignores search and hash, so this is the file on disk.
    return { navigateUrl: target, localPath: fileURLToPath(new URL(target)) };
  }

  // A filesystem path. Test it whole first so a filename that legitimately contains
  // '?' or '#' still resolves, and only then split off a query/fragment suffix.
  let filePath = target;
  let suffix = '';
  if (!fs.existsSync(target)) {
    const cut = target.search(/[?#]/);
    if (cut !== -1) {
      filePath = target.slice(0, cut);
      suffix = target.slice(cut);
    }
  }
  const resolved = path.resolve(filePath);
  return { navigateUrl: pathToFileURL(resolved).href + suffix, localPath: resolved };
}

/**
 * Resolve --url, confirming that a local target actually exists.
 *
 * A missing local page is fatal by default. Substituting different content while
 * reporting healthy is the worst outcome for an unattended display: the stream stays
 * up so nothing alerts, and the wrong thing plays until a human happens to look at a
 * screen. Pass fallbackDemoPage to opt back into the old behaviour.
 */
export function resolveStartUrl(
  target: string,
  opts: { fallbackDemoPage?: boolean; demoPage?: string } = {}
): string {
  const resolved = resolveTarget(target);
  if (!resolved.localPath || fs.existsSync(resolved.localPath)) return resolved.navigateUrl;

  if (opts.fallbackDemoPage) {
    console.warn(`[url] Local page not found, falling back to demo page: ${resolved.localPath}`);
    return resolveTarget(opts.demoPage ?? DEMO_PAGE).navigateUrl;
  }

  throw new Error(
    `Local page not found: ${resolved.localPath} (from --url '${target}').\n` +
    `  Pass a filesystem path or file:// URL that exists inside the container - a bind\n` +
    `  mount may be missing. Use --fallback-demo-page to stream the bundled demo page\n` +
    `  instead of exiting.`
  );
}
const VISIBILITY_OVERRIDE_SCRIPT = `
  Object.defineProperty(document, 'hidden', { get: () => false });
  Object.defineProperty(document, 'visibilityState', { get: () => 'visible' });
`;

export class PageStreamer {
  private browser?: Browser;
  private page?: Page;
  private persistentContext?: BrowserContext;
  private ff?: ChildProcessWithoutNullStreams;
  private refreshing = false;
  private stopping = false;
  private restartAttempt = 0;
  private restartTimer?: NodeJS.Timeout;
  private healthTimer?: NodeJS.Timeout;
  private startTime = Date.now();
  private lastFfmpegExitCode: number | null = null;
  private autoRefreshTimer?: NodeJS.Timeout;
  private userDataDir?: string;
  private suppressApplied = false;
  private xdotoolTried = false;
  private startUrl?: string; // resolved by start(); see resolveStartUrl

  constructor(private opts: StreamOptions) {}

  async start() {
    // Direct video file mode: skip browser entirely
    if (this.opts.videoFile) {
      if (!fs.existsSync(this.opts.videoFile)) {
        throw new Error(`Video file not found: ${this.opts.videoFile}`);
      }
      console.log(`[video-file] Direct video file mode: ${this.opts.videoFile}`);
      await this.launchFfmpeg();
      this.startHealthLoop();
      return;
    }
    // Browser-based streaming mode. Resolve up front so a missing local page fails
    // here, before ffmpeg starts publishing, rather than streaming the wrong content.
    this.startUrl = resolveStartUrl(this.opts.url, {
      fallbackDemoPage: this.opts.fallbackDemoPage,
    });
    await this.launchBrowser();
    await this.launchFfmpeg();
    this.startHealthLoop();
  }

  async launchBrowser() {
    const commonArgs = [
      '--disable-dev-shm-usage',
      '--no-sandbox',
      `--window-size=${this.opts.width},${this.opts.height}`,
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--disable-gpu-compositing',
      '--dbus-stub',
      ...(this.opts.fullscreen ? [
        '--kiosk',
        '--start-fullscreen',
        '--hide-scrollbars',
        '--disable-infobars',
        '--autoplay-policy=no-user-gesture-required'
      ] : [])
    ];
    // start() resolves this; recompute for callers that drive launchBrowser directly.
    const startUrl = this.startUrl ?? this.toFileUrlIfNeeded(this.opts.url);
    const PAGE_LOAD_TIMEOUT_MS = 30000; // 30 seconds

    if (this.opts.appMode) {
      // Use persistent context so Chromium honors --app without spawning an unattached window.
      this.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgstream-')); // ephemeral profile
      commonArgs.push(`--app=${startUrl}`);
      commonArgs.push('--no-first-run','--no-default-browser-check','--disable-features=TranslateUI','--disable-translate');
      if (this.opts.suppressAutomationBanner) {
        // Additional blink feature disable to reduce automation indicators
        commonArgs.push('--disable-blink-features=AutomationControlled');
      }
      this.persistentContext = await chromium.launchPersistentContext(this.userDataDir, {
        headless: this.opts.headless,
        args: commonArgs,
        viewport: { width: this.opts.width, height: this.opts.height },
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false
      });
      if (this.opts.suppressAutomationBanner) {
        await this.installAutomationBannerSuppression(this.persistentContext);
      }
      // Inject visibility override early via init script
      await this.persistentContext.addInitScript({ content: VISIBILITY_OVERRIDE_SCRIPT });
      // First page should be the app window.
      let pageFound = this.persistentContext.pages()[0];
      if (!pageFound) {
        pageFound = await this.persistentContext.newPage();
        this.reinjectOnEveryLoad(pageFound);
        // Add custom headers before navigation
        await pageFound.setExtraHTTPHeaders({
          'x-wdsoit-bot-bypass': 'true'
        });
        console.log(`[page-load] Loading page: ${startUrl} (timeout: ${PAGE_LOAD_TIMEOUT_MS}ms)`);
        try {
          await pageFound.goto(startUrl, { timeout: PAGE_LOAD_TIMEOUT_MS, waitUntil: 'domcontentloaded' });
          console.log('[page-load] Page loaded successfully');
        } catch (err: any) {
          if (err.name === 'TimeoutError') {
            console.warn(`[page-load] WARNING: Page load timed out after ${PAGE_LOAD_TIMEOUT_MS}ms`);
            console.warn(`[page-load] URL: ${startUrl}`);
            console.warn('[page-load] Continuing with partial page load - ffmpeg will start but page may not be fully rendered');
          } else {
            throw err;
          }
        }
      } else {
        // Page already exists (app mode auto-navigated). Set custom headers and reload.
        this.reinjectOnEveryLoad(pageFound);
        await pageFound.setExtraHTTPHeaders({
          'x-wdsoit-bot-bypass': 'true'
        });
        console.log(`[page-load] Reloading page with bypass header: ${startUrl} (timeout: ${PAGE_LOAD_TIMEOUT_MS}ms)`);
        try {
          await pageFound.reload({ timeout: PAGE_LOAD_TIMEOUT_MS, waitUntil: 'domcontentloaded' });
          console.log('[page-load] Page reloaded successfully');
        } catch (err: any) {
          if (err.name === 'TimeoutError') {
            console.warn(`[page-load] WARNING: Page reload timed out after ${PAGE_LOAD_TIMEOUT_MS}ms`);
            console.warn(`[page-load] URL: ${startUrl}`);
            console.warn('[page-load] Continuing with partial page load - ffmpeg will start but page may not be fully rendered');
          } else {
            throw err;
          }
        }
      }
      this.page = pageFound;
      // Expose browser object for unified shutdown logic
  const b = this.persistentContext.browser();
  if (b) this.browser = b;
    } else {
      this.browser = await chromium.launch({
        headless: this.opts.headless,
        args: commonArgs,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false
      });
      const ctx = await this.browser.newContext({ viewport: { width: this.opts.width, height: this.opts.height } });
      if (this.opts.suppressAutomationBanner) {
        await this.installAutomationBannerSuppression(ctx);
      }
      // Inject visibility override early via init script
      await ctx.addInitScript({ content: VISIBILITY_OVERRIDE_SCRIPT });
      this.page = await ctx.newPage();
      this.reinjectOnEveryLoad(this.page);
      // Add custom headers
      await this.page.setExtraHTTPHeaders({
        'x-wdsoit-bot-bypass': 'true'
      });
      const MAX_NAV_RETRIES = 12; // Allow up to 60s for cold-boot network/DNS resolution
      for (let attempt = 1; attempt <= MAX_NAV_RETRIES; attempt++) {
        try {
          console.log(`[page-load] Loading page: ${startUrl} (attempt ${attempt}/${MAX_NAV_RETRIES})`);
          await this.page.goto(startUrl, { timeout: PAGE_LOAD_TIMEOUT_MS, waitUntil: 'domcontentloaded' });
          console.log('[page-load] Page loaded successfully');
          break;
        } catch (err: any) {
          if (err.name === 'TimeoutError') {
            console.warn(`[page-load] WARNING: Page load timed out after ${PAGE_LOAD_TIMEOUT_MS}ms`);
            console.warn(`[page-load] URL: ${startUrl}`);
            console.warn('[page-load] Continuing with partial page load - ffmpeg will start but page may not be fully rendered');
            break;
          }
          console.warn(`[page-load] Initial page load attempt ${attempt}/${MAX_NAV_RETRIES} failed: ${err.message || err}`);
          if (attempt < MAX_NAV_RETRIES) {
            console.log('[page-load] Waiting 5s for network/DNS connectivity before retry...');
            await new Promise(resolve => setTimeout(resolve, 5000));
          } else {
            console.warn('[page-load] Max retries reached; continuing startup with partial/error state.');
          }
        }
      }
    }
    // Inject custom content
    await this.injectCustomContent(this.page);
    if (this.page) {
      try {
        await this.page.mouse.move(0, 0);
      } catch {
        // ignore
      }
    }
    if (this.opts.fullscreen && this.page) {
      try {
        await this.page.evaluate(() => { try { document.body?.focus(); } catch {} });
        await this.page.evaluate(() => {
          const el: any = document.documentElement; if (el?.requestFullscreen) el.requestFullscreen().catch(()=>{});
        });
        try { await this.page.keyboard.press('F11'); } catch {}
      } catch {
        // ignore
      }
    }
    // Schedule xdotool-based infobar dismissal if requested
    if (this.opts.autoDismissInfobar) {
      this.tryDismissInfobarLoop().catch(err => console.error('xdotool infobar dismissal failed', err));
    }
  }

  private async installAutomationBannerSuppression(ctx: BrowserContext) {
    if (this.suppressApplied) return;
    this.suppressApplied = true;
    const inject = () => {
      try {
        // Remove automation UI indicators repeatedly using MutationObserver
        const kill = () => {
          const needle = /is being controlled by automated test software/i;
          const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
          while (walker.nextNode()) {
            const el = walker.currentNode as HTMLElement;
            if (!el) continue;
            const txt = el.innerText || '';
            if (needle.test(txt)) {
              el.style.display = 'none';
              el.setAttribute('data-automation-hidden','1');
            }
          }
        };
        kill();
        const mo = new MutationObserver(() => kill());
        mo.observe(document.documentElement, { childList: true, subtree: true });
        // Also override navigator.webdriver property common detection
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      } catch {}
    };
    await ctx.addInitScript(inject);
    // Apply to any already existing pages
    for (const p of ctx.pages()) {
      try { await p.addInitScript(inject); await p.evaluate(() => {}); } catch {}
    }
    ctx.on('page', page => {
      page.addInitScript(inject).catch(()=>{});
      page.on('domcontentloaded', () => {
        page.evaluate(() => {}).catch(()=>{});
      });
    });
  }

  toFileUrlIfNeeded(u: string) {
    // Delegates to resolveTarget so file:// URLs, query strings and fragments survive.
    return resolveTarget(u).navigateUrl;
  }

  buildFfmpegArgs(): string[] {
    // Build ffmpeg command with correct ordering: all inputs first, then encoding/output options.
    const { width, height, fps, ingest, preset, videoBitrate, audioBitrate, format, extraFfmpeg, videoFile, videoLoop } = this.opts;

    // Direct video file input mode (bypasses x11grab)
    if (videoFile) {
      return this.buildVideoFileArgs();
    }

    const display = process.env.DISPLAY || ':99';
    // Allow input-level tuning flags via environment variable (space-separated),
    // e.g. INPUT_FFMPEG_FLAGS='-thread_queue_size 512 -probesize 5M'
    const inputFlagsRaw = process.env.INPUT_FFMPEG_FLAGS || '';
    const inputFlags = inputFlagsRaw ? inputFlagsRaw.split(/\s+/).filter(Boolean) : [];
    const args: string[] = [
      // Improve robustness of the X11 input capture by adding input-side options
      // before the x11grab input. These reduce dropped frames under load in VM
      // environments (thread queue, larger probe/analyze sizes).
      // Input-level tuning (user-visible values as recommended):
      ...inputFlags,
      // Video input (X11)
      '-f','x11grab',
      '-draw_mouse', (this.opts.drawMouse ?? (process.env.DRAW_MOUSE === '1' || process.env.DRAW_MOUSE === 'true')) ? '1' : '0',
      '-framerate', String(fps),
      '-video_size', `${width}x${height}`,
      '-i', display,
    ];
    if (audioBitrate) {
      // Silent audio source input before specifying output codecs
      args.push('-f','lavfi','-i','anullsrc=channel_layout=stereo:sample_rate=44100');
    }
    // Encoding options (apply to outputs, must come after all -i inputs)
    args.push(
      '-c:v','libx264',
      '-preset', preset,
      '-tune','zerolatency',
      '-pix_fmt','yuv420p',
      '-b:v', videoBitrate,
      '-maxrate', videoBitrate,
      '-bufsize', (parseInt(videoBitrate) * 2) + 'k',
      '-g', String(fps * 2)
    );
    if (audioBitrate) {
      args.push('-c:a','aac','-b:a', audioBitrate);
    }
    // Inject crop filter if requested (before user-supplied extra args so they can still override with -filter_complex later)
    if (this.opts.cropInfobar && this.opts.cropInfobar > 0) {
      const cropH = this.opts.cropInfobar;
      const newHeight = this.opts.height - cropH;
      if (newHeight > 0) {
        // Prepend / merge with existing -vf if present in extra args would be complex; simpler: add -vf here if user didn't already.
        // If user also supplies -vf later ffmpeg will use the last occurrence, so we only add if not present in extraFfmpeg.
        const hasUserVf = extraFfmpeg.some(a => a === '-vf' || a === '-filter:v' || a === '-filter_complex');
        if (!hasUserVf) {
          args.push('-vf', `crop=${width}:${newHeight}:0:${cropH}`);
        } else {
          // If user has its own -vf we can attempt to chain via filter_complex but that's riskier; log advisory.
          console.warn('[crop-infobar] User-provided video filters detected; automatic crop not injected. Add crop manually if needed (crop=w:h:0:TOP).');
        }
      } else {
        console.warn(`[crop-infobar] Requested crop (${cropH}px) >= height (${this.opts.height}px); ignoring.`);
      }
    }
    // Extra user-supplied args before container/output format
    args.push(...extraFfmpeg);
    args.push('-f', format, ingest);
    return args;
  }

  private buildVideoFileArgs(): string[] {
    const { videoFile, videoLoop, fps, ingest, preset, videoBitrate, audioBitrate, format, extraFfmpeg, width, height, overlayLeft, overlayRight, citeText } = this.opts;
    // Allow input-level tuning flags via environment variable
    const inputFlagsRaw = process.env.INPUT_FFMPEG_FLAGS || '';
    const inputFlags = inputFlagsRaw ? inputFlagsRaw.split(/\s+/).filter(Boolean) : [];

    const args: string[] = [
      ...inputFlags,
    ];

    // Loop option must come before -i for input looping
    if (videoLoop) {
      args.push('-stream_loop', '-1'); // -1 = infinite loop
    }

    // Video file input
    args.push('-re'); // Read input at native frame rate (real-time)
    args.push('-i', videoFile!);

    // Check if the video file likely has audio (we'll let FFmpeg handle it)
    // If no audio track exists, add silent audio source
    // Use a filter to handle audio conditionally - simpler approach: always add null audio and map
    args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');

    // Build filter graph: scale video to target resolution and apply optional overlays/citation text
    const hasOverlayLeft = overlayLeft && fs.existsSync(overlayLeft);
    const hasOverlayRight = overlayRight && fs.existsSync(overlayRight);

    if (hasOverlayLeft || hasOverlayRight || citeText) {
      let filterChain = `[in]scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,fps=${fps}[scaled]`;
      let currentLabel = '[scaled]';
      let count = 1;

      if (hasOverlayLeft) {
        filterChain += `;movie=${overlayLeft},scale=-1:150[logo_l]`;
        filterChain += `;${currentLabel}[logo_l]overlay=10:H-h-10[v${count}]`;
        currentLabel = `[v${count}]`;
        count++;
      }

      if (hasOverlayRight) {
        filterChain += `;movie=${overlayRight},scale=-1:150[logo_r]`;
        filterChain += `;${currentLabel}[logo_r]overlay=W-w-10:H-h-10[v${count}]`;
        currentLabel = `[v${count}]`;
        count++;
      }

      if (citeText) {
        const escapedText = citeText.replace(/'/g, "'\\''");
        const defaultFont = '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf';
        const fontfileOption = fs.existsSync(defaultFont) ? `:fontfile=${defaultFont}` : '';
        filterChain += `;${currentLabel}drawtext=text='${escapedText}'${fontfileOption}:fontsize=24:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=5:x=(w-text_w)/2:y=h-text_h-20[v${count}]`;
        currentLabel = `[v${count}]`;
        count++;
      }

      filterChain += `;${currentLabel}null`;
      args.push('-vf', filterChain);
    } else {
      const videoFilters: string[] = [];
      videoFilters.push(`scale=${width}:${height}:force_original_aspect_ratio=decrease`);
      videoFilters.push(`pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`);
      videoFilters.push(`fps=${fps}`);
      args.push('-vf', videoFilters.join(','));
    }

    // Encoding options
    args.push(
      '-c:v', 'libx264',
      '-preset', preset,
      '-tune', 'zerolatency',
      '-pix_fmt', 'yuv420p',
      '-b:v', videoBitrate,
      '-maxrate', videoBitrate,
      '-bufsize', (parseInt(videoBitrate) * 2) + 'k',
      '-g', String(fps * 2)
    );

    // Audio: prefer source audio (0:a) if available, otherwise use null source (1:a)
    // Using -map with fallback: first try file audio, then null audio
    args.push('-map', '0:v:0'); // Video from file
    args.push('-map', '0:a:0?'); // Audio from file (optional - ? means don't fail if missing)

    if (audioBitrate) {
      args.push('-c:a', 'aac', '-b:a', audioBitrate);
    }

    // For files without audio, we need a different approach
    // Use filter_complex for conditional audio handling
    // Simpler: let ffmpeg fail gracefully on missing audio then handle
    // Actually simplest: always add silent audio as a fallback track
    // We'll use -shortest to avoid issues with infinite null audio

    // Extra user-supplied args
    args.push(...extraFfmpeg);

    // Output format and destination
    args.push('-f', format, ingest);

    return args;
  }

  async launchFfmpeg() {
    const args = this.buildFfmpegArgs();
    // Support writing ffmpeg report files inside the container by setting
    // FFREPORT_DIR to a writable path (e.g. /out) or enabling ENABLE_FFREPORT=1.
    // When enabled we set FFREPORT=file=<dir>/ffreport-PID-TIMESTAMP.log:level=32
    const ffreportDir = process.env.FFREPORT_DIR || '/out';
    const enableReport = (process.env.ENABLE_FFREPORT === '1') || !!process.env.FFREPORT_DIR;
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (enableReport) {
      const stamp = Date.now();
      env.FFREPORT = `file=${ffreportDir}/ffreport-${process.pid}-${stamp}.log:level=32`;
      console.log('[ffmpeg-report] FFREPORT set to', env.FFREPORT);
    }
    const child = spawn('ffmpeg', args, { stdio: ['ignore','inherit','inherit'], env });
    this.ff = child as unknown as ChildProcessWithoutNullStreams; // relaxed cast
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      console.log(`ffmpeg exited code=${code} signal=${signal}`);
      this.lastFfmpegExitCode = code;
      this.scheduleRestartIfNeeded(code);
    });
  }

  async refreshPage() {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      if (!this.page) return;
      const PAGE_LOAD_TIMEOUT_MS = 30000; // 30 seconds
      console.log('[page-load] Refreshing streamed page...');
      try {
        await this.page.reload({ timeout: PAGE_LOAD_TIMEOUT_MS, waitUntil: 'domcontentloaded' });
        console.log('[page-load] Refresh complete.');
      } catch (err: any) {
        if (err.name === 'TimeoutError') {
          console.warn(`[page-load] WARNING: Page refresh timed out after ${PAGE_LOAD_TIMEOUT_MS}ms`);
          console.warn('[page-load] Continuing with partial page load');
        } else {
          console.warn(`[page-load] WARNING: Page reload failed (${err.message || err}); trying fallback navigation...`);
          try {
            await this.page.goto(this.opts.url, { timeout: PAGE_LOAD_TIMEOUT_MS, waitUntil: 'domcontentloaded' });
            console.log('[page-load] Fallback navigation complete.');
          } catch (fallbackErr: any) {
            console.error('[page-load] Fallback navigation also failed:', fallbackErr.message || fallbackErr);
          }
        }
      }
      // Re-inject custom content after reload
      await this.injectCustomContent(this.page);
    } finally {
      this.refreshing = false;
    }
  }

  async stop() {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    if (this.healthTimer) clearTimeout(this.healthTimer);
    if (this.autoRefreshTimer) clearInterval(this.autoRefreshTimer);
    await this.page?.close();
    if (this.persistentContext) {
      await this.persistentContext.close();
    } else {
      await this.browser?.close();
    }
    if (this.userDataDir) {
      // Best-effort cleanup of the temporary profile directory
      try { fs.rmSync(this.userDataDir, { recursive: true, force: true }); } catch {}
    }
    if (this.ff && !this.ff.killed) this.ff.kill('SIGINT');
  }

  private scheduleRestartIfNeeded(code: number | null) {
    const { ingest, reconnectAttempts, reconnectInitialDelayMs, reconnectMaxDelayMs } = this.opts;
    if (this.stopping) return;
    if (code === 0) return; // clean exit
    const retryProtocol = this.isRetryProtocol(ingest);
    if (!retryProtocol) {
      console.error(`ffmpeg exited (code=${code}). Ingest protocol not configured for auto-retry. Exiting with code 11.`);
      // Give the event loop a tick so logs flush
      setTimeout(() => process.exit(11), 10);
      return;
    }
    // Retry path
    if (reconnectAttempts !== 0 && this.restartAttempt >= reconnectAttempts) {
      console.error(`${this.protocolName(ingest)} reconnect attempts exhausted (${this.restartAttempt}/${reconnectAttempts}). Giving up.`);
      this.printFailureHelp(ingest);
      setTimeout(()=> process.exit(10), 10);
      return;
    }
    this.restartAttempt += 1;
    const delay = Math.min(reconnectInitialDelayMs * Math.pow(2, this.restartAttempt - 1), reconnectMaxDelayMs);
    console.warn(`ffmpeg exited (code=${code}). Scheduling ${this.protocolName(ingest)} reconnect attempt ${this.restartAttempt} in ${delay}ms`);
    this.restartTimer = setTimeout(() => {
      // The wait is over, so nothing is pending any more. Without this the handle
      // outlives the timer that already fired and `retrying` in the health line stays
      // true for the life of the container - after one reconnect, every health line
      // claims the stream is down while it streams perfectly. On 2026-09-23 that had all
      // ten containers on display-1 reporting retrying:true twenty minutes after they had
      // recovered, which is worse than not reporting at all.
      this.restartTimer = undefined;
      if (this.stopping) return;
      this.launchFfmpeg().catch(err => console.error('ffmpeg restart failed', err));
    }, delay);
  }

  private printSrtFailureHelp(ingest: string) {
    // Attempt to extract host:port for guidance
    const match = ingest.match(/^srt:\/\/(\[[^\]]+\]|[^:\/?]+)(?::(\d+))?/i);
    const host = match?.[1] || 'HOST';
    const port = match?.[2] || 'PORT';
    console.error('\nSRT connection failed permanently. Troubleshooting suggestions:');
    console.error(`  • Verify the ingest listener is running and accessible: srt://${host}:${port}`);
    console.error('  • Confirm any firewalls / security groups allow UDP on the SRT port.');
    console.error('  • Check that the streamid or query params are correct for the target provider.');
    console.error('  • Test locally:');
    console.error(`      ffmpeg -loglevel info -f mpegts -i "${ingest.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" -f null -`);
    console.error('  • Or run a local listener to validate output:');
    console.error('      ffmpeg -f mpegts -i "srt://:9000?mode=listener" -f null -');
    console.error('  • Increase verbosity with: --extra-ffmpeg -loglevel verbose');
    console.error('  • Enable infinite retries: --reconnect-attempts 0');
  }

  private printRtmpFailureHelp(ingest: string) {
    console.error('\nRTMP connection failed permanently. Troubleshooting suggestions:');
    console.error('  • Verify the RTMP endpoint is reachable (TCP) and the stream key/path is correct.');
    console.error('  • Check for required application context (e.g. rtmp://host/app/KEY).');
    console.error('  • Validate with a simple publish test:');
    console.error(`      ffmpeg -re -f lavfi -i testsrc=size=1280x720:rate=30 -f lavfi -i anullsrc -c:v libx264 -t 5 -f flv "${ingest.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
    console.error('  • Some services require flv muxing: use --format flv');
    console.error('  • Increase verbosity with: --extra-ffmpeg -loglevel verbose');
  }

  private printFailureHelp(ingest: string) {
    if (/^srt:\/\//i.test(ingest)) return this.printSrtFailureHelp(ingest);
    if (/^rtmps?:\/\//i.test(ingest)) return this.printRtmpFailureHelp(ingest);
  }

  private isRetryProtocol(ingest: string) {
    return /^srt:\/\//i.test(ingest) || /^rtmps?:\/\//i.test(ingest);
  }

  private protocolName(ingest: string) {
    if (/^srt:\/\//i.test(ingest)) return 'SRT';
    if (/^rtmps?:\/\//i.test(ingest)) return 'RTMP';
    return 'INGEST';
  }

  private startHealthLoop() {
    const { healthIntervalSeconds, ingest } = this.opts;
    if (!healthIntervalSeconds || healthIntervalSeconds <= 0) return;
    const intervalMs = healthIntervalSeconds * 1000;
    this.healthTimer = setInterval(() => {
      const now = Date.now();
      const uptimeSec = ((now - this.startTime) / 1000).toFixed(1);
      const payload = {
        type: 'health',
        ts: new Date().toISOString(),
        uptimeSec: Number(uptimeSec),
        ingest,
        protocol: this.protocolName(ingest),
        restartAttempt: this.restartAttempt,
        lastFfmpegExitCode: this.lastFfmpegExitCode,
        retrying: !!this.restartTimer,
        infobarDismissTried: this.xdotoolTried,
      };
      try {
        console.log('[health]', JSON.stringify(payload));
      } catch (e) {
        // ignore
      }
    }, intervalMs);
  }

  // Attempt to find & close Chromium infobar using xdotool heuristics.
  private async tryDismissInfobarLoop() {
    if (this.xdotoolTried) return; // only schedule once
    this.xdotoolTried = true;
    const { spawn } = await import('node:child_process');
    // Two-tier approach:
    // 1. Use wmctrl to focus Chromium app windows (brings to front) to ensure clicks register.
    // 2. Use xdotool with geometry-based sweep (existing logic).
    const cmd = 'xdotool';
    const wmctrl = 'wmctrl';
    const focusChromium = () => new Promise<void>(res => {
      const proc = spawn(wmctrl, ['-lx']);
      let out = '';
      proc.stdout.on('data', d => out += d.toString());
      proc.on('exit', () => {
        out.split(/\n/).forEach(line => {
          // Typical format: 0x03600007  0 host chromium.Chromium  Title
          if (/chromium/i.test(line)) {
            const wid = line.split(/\s+/)[0];
            if (wid) spawn(wmctrl, ['-ia', wid]).on('error',()=>{});
          }
        });
        res();
      });
      proc.on('error', () => res());
    });
    const attempt = (iteration: number) => new Promise<void>(resolve => {
      const search = spawn(cmd, ['search','--classname','chromium']);
      let buf = '';
      search.stdout.on('data', d => buf += d.toString());
      const done = () => resolve();
      search.on('error', done);
      search.on('exit', code => {
        if (code !== 0 || !buf.trim()) return done();
        const wins = buf.trim().split(/\s+/).slice(0,8);
        wins.forEach(w => {
          // Retrieve geometry to tailor click positions (best-effort)
          const geo = spawn(cmd, ['getwindowgeometry','--shell', w]);
          let gBuf = '';
          geo.stdout.on('data', d => gBuf += d.toString());
          geo.on('exit', () => {
            // Parse WIDTH=, HEIGHT=
            let W = this.opts.width; let H = this.opts.height;
            const wMatch = gBuf.match(/WIDTH=(\d+)/); if (wMatch) W = parseInt(wMatch[1],10);
            const hMatch = gBuf.match(/HEIGHT=(\d+)/); if (hMatch) H = parseInt(hMatch[1],10);
            // Candidate positions: sweep top-right area plus legacy center click.
            const xs: number[] = [];
            const rightOffsets = [20, 40, 60, 90];
            rightOffsets.forEach(off => { if (W - off > 0) xs.push(W - off); });
            xs.push(Math.floor(W/2)); // fallback center
            const ys = [10, 14, 18, 22]; // different possible infobar heights / scaling
            // For each combination issue a quick move + click.
            xs.forEach(x => ys.forEach(y => {
              const seq: string[][] = [
                ['mousemove','--window', w, String(x), String(y)],
                ['click','1']
              ];
              seq.forEach(args => spawn(cmd, args).on('error',()=>{}));
            }));
            // Also try ESC key (occasionally closes transient bars)
            spawn(cmd, ['key','--window', w, 'Escape']).on('error',()=>{});
          });
        });
        resolve();
      });
    });
    // Try multiple spaced attempts allowing window + infobar to settle / reappear.
    const attempts = 7;
    for (let i=0;i<attempts;i++) {
      await new Promise(r => setTimeout(r, 700 + i*450));
      await focusChromium();
      await attempt(i);
    }
  }

  /**
   * Re-apply --inject-css/--inject-js on EVERY main-frame load, not only the loads
   * page-stream starts itself.
   *
   * Chromium reloads a page on its own: its network error page retries when connectivity
   * returns, and a captured page may meta-refresh or set location. None of those go through
   * refreshPage(), and addStyleTag/addScriptTag live only as long as the document they were
   * added to. On 2026-12-01 a 90-minute network loss on display-1 ended with every channel
   * back on air but unstyled, until someone ran the refresh workflow by hand.
   *
   * This is a domcontentloaded listener rather than an init script so each load re-reads
   * the files: a stylesheet changed by a deploy still takes effect on the next refresh,
   * without a container restart. injectCustomContent is idempotent per document, so the
   * explicit calls after page-stream's own loads and this listener cannot double up.
   */
  private reinjectOnEveryLoad(page: Page) {
    if (!this.opts.injectCss && !this.opts.injectJs) return;
    page.on('domcontentloaded', () => {
      this.injectCustomContent(page).catch(err =>
        console.error('[inject] Re-injection after page load failed:', err));
    });
  }

  private async injectCustomContent(page: Page) {
    if (!this.opts.injectCss && !this.opts.injectJs) return;
    // Chromium's own network error page: nothing of ours belongs there, and its
    // auto-reload into the real page fires domcontentloaded again.
    if (page.isClosed() || page.url().startsWith('chrome-error://')) return;
    // Read every file before touching the page, so nothing slow sits between claim and
    // insert. Read on EVERY load, so changing a listed file takes effect on the next reload.
    const css = await readInjectList(this.opts.injectCss, 'CSS');
    const js = await readInjectList(this.opts.injectJs, 'JS');
    if (css.length === 0 && js.length === 0) return;
    // Claim the document and insert every tag in ONE evaluate, which runs to completion
    // inside a single document. Separate calls (claim, addStyleTag, addScriptTag) can
    // straddle a navigation: CI caught the claim landing in the old document and the
    // script in the new one, whose own load then ran the channel JS a second time. Two
    // callers racing (this listener and an explicit call after goto or refreshPage)
    // cannot both claim, so no listed script ever runs twice in one document.
    let injected = false;
    try {
      injected = await page.evaluate(({ css, js }) => {
        const key = Symbol.for('page-stream.custom-content');
        const w = window as any;
        if (w[key]) return false;
        Object.defineProperty(w, key, { value: true });
        const parent = document.head || document.documentElement;
        // Stylesheets in list order, so a later file wins a tie, as on the command line.
        for (const text of css) {
          const style = document.createElement('style');
          style.textContent = text;
          parent.appendChild(style);
        }
        // An inline script runs synchronously when appended, so these run in list order
        // and each sees what the previous one left on window.
        for (const text of js) {
          const script = document.createElement('script');
          script.textContent = text;
          parent.appendChild(script);
        }
        return true;
      }, { css: css.map(f => f.text), js: js.map(f => f.text) });
    } catch (err: any) {
      // The document was replaced mid-call; that load's own event will inject.
      console.warn(`[inject] Skipped a document that navigated away: ${err.message || err}`);
      return;
    }
    if (!injected) return;
    for (const f of css) console.log(`Injected CSS from ${f.file}`);
    for (const f of js) console.log(`Injected JS from ${f.file}`);
  }
}

/**
 * Split an --inject-css/--inject-js value into its files: comma-separated, whitespace
 * around each name ignored, empty entries dropped. A single path is a list of one, so
 * every existing invocation means what it did before.
 */
export function parseInjectList(value: string | undefined): string[] {
  return (value ?? '').split(',').map(s => s.trim()).filter(Boolean);
}

/**
 * Read each listed file. A missing or unreadable file is skipped with a message and the
 * rest still apply: one absent overlay must not cost a channel its own stylesheet.
 */
async function readInjectList(value: string | undefined, kind: string) {
  const out: { file: string; text: string }[] = [];
  for (const file of parseInjectList(value)) {
    if (!fs.existsSync(file)) {
      console.warn(`${kind} file ${file} not found; skipping injection`);
      continue;
    }
    try {
      out.push({ file, text: await readFileWithRetry(file) });
    } catch (err) {
      console.error(`Failed to read ${kind} from ${file}:`, err);
    }
  }
  return out;
}

async function main() {
  const program = new Command();
  program
    .name('page-stream')
    .description('Stream a web page (local file or URL) to an ingest (SRT/RTMP/etc)')
    .requiredOption('-i, --ingest <uri>', 'Ingest URI (e.g. srt://host:port?streamid=... or rtmp://...)')
    .option('-u, --url <url>', 'Page URL or local file path', DEMO_PAGE)
  .option('--width <n>', 'Width', (v: string)=>parseInt(v,10), 1280)
  .option('--height <n>', 'Height', (v: string)=>parseInt(v,10), 720)
  .option('--fps <n>', 'Frames per second', (v: string)=>parseInt(v,10), 30)
    .option('--preset <p>', 'x264 preset', 'veryfast')
    .option('--video-bitrate <kbps>', 'Video bitrate (k)', '2500k')
    .option('--audio-bitrate <kbps>', 'Audio bitrate (k)', '128k')
    .option('--format <fmt>', 'Output container format', 'mpegts')
    .option('--extra-ffmpeg <args...>', 'Extra raw ffmpeg args appended before output')
    .option('--no-headless', 'Disable headless (show window if DISPLAY)')
    .option('--no-fullscreen', 'Disable fullscreen (windowed)')
  .option('--no-app-mode', 'Disable Chromium app mode (show full browser UI)')
  .option('--no-suppress-automation-banner', 'Do not hide Chromium automation banner')
  .option('--auto-dismiss-infobar', 'Attempt to auto-dismiss Chromium automation infobar using xdotool (best effort)', false)
  .option('--crop-infobar <px>', 'Crop this many pixels from the top of the captured video (removes persistent infobar rather than clicking it)', (v: string)=>parseInt(v,10), 0)
  .option('--inject-css <files>', 'Inject CSS into the page; comma-separate several files, applied in order')
  .option('--inject-js <files>', 'Inject JavaScript into the page; comma-separate several files, run in order')
  .option('--fallback-demo-page', 'If a local --url does not exist, stream the bundled demo page instead of exiting (legacy behaviour; hides misconfiguration)', false)
    .option('--refresh-signal <sig>', 'POSIX signal to trigger page refresh', 'SIGHUP')
    .option('--graceful-stop-signal <sig>', 'Signal to gracefully stop', 'SIGTERM')
  .option('--reconnect-attempts <n>', 'Max reconnect attempts for SRT (0 = infinite)', '0')
  .option('--reconnect-initial-delay-ms <n>', 'Initial reconnect delay (ms)', '1000')
  .option('--reconnect-max-delay-ms <n>', 'Max reconnect delay (ms)', '15000')
  .option('--health-interval-seconds <n>', 'Interval for structured health log lines (0=disable)', '30')
  .option('--auto-refresh-seconds <n>', 'Automatically refresh the page every N seconds (0=disable)', '0')
  .option('--video-file <path>', 'Stream video file directly (bypasses browser/Xvfb)')
  .option('--video-loop', 'Loop video file continuously (requires --video-file)', false)
  .option('--overlay-left <path>', 'Path to image overlay in lower left corner')
  .option('--overlay-right <path>', 'Path to image overlay in lower right corner')
  .option('--cite-text <text>', 'Overlay citation text along the bottom center of the looping video')
  .option('--draw-mouse', 'Draw mouse cursor in video capture (default: false)', false)
    .parse(process.argv);

  const opts = program.opts();
  // CLI flags --inject-css/--inject-js may be omitted; allow environment fallback
  if (!opts.injectCss && process.env.INJECT_CSS) opts.injectCss = process.env.INJECT_CSS;
  if (!opts.injectJs && process.env.INJECT_JS) opts.injectJs = process.env.INJECT_JS;
  if (!opts.overlayLeft && process.env.OVERLAY_LEFT) opts.overlayLeft = process.env.OVERLAY_LEFT;
  if (!opts.overlayRight && process.env.OVERLAY_RIGHT) opts.overlayRight = process.env.OVERLAY_RIGHT;
  if (!opts.citeText && process.env.CITE_TEXT) opts.citeText = process.env.CITE_TEXT;
  // Automatic display size fallback: If env WIDTH/HEIGHT (Xvfb) differ from requested capture size,
  // override the CLI width/height to prevent x11grab mismatch errors.
  const envW = process.env.WIDTH ? parseInt(process.env.WIDTH,10) : undefined;
  const envH = process.env.HEIGHT ? parseInt(process.env.HEIGHT,10) : undefined;
  if (envW && envH && (envW !== opts.width || envH !== opts.height)) {
    console.warn(`[display-mismatch] WARNING: Requested capture ${opts.width}x${opts.height} overridden to match Xvfb env ${envW}x${envH}.`);
    console.warn('  Reason: differing sizes cause ffmpeg x11grab errors (capture area outside screen).');
    console.warn('  To control resolution explicitly either:');
    console.warn('    • Pass matching --width/--height OR');
    console.warn('    • Unset WIDTH/HEIGHT env vars so CLI values apply, OR');
    console.warn('    • Set both env and CLI to the same intended resolution.');
    opts.width = envW;
    opts.height = envH;
  }
  const streamer = new PageStreamer({
    url: opts.url,
    ingest: opts.ingest,
    width: opts.width,
    height: opts.height,
    fps: opts.fps,
    preset: opts.preset,
    videoBitrate: opts.videoBitrate,
    audioBitrate: opts.audioBitrate,
    format: opts.format,
    extraFfmpeg: opts.extraFfmpeg || [],
    headless: false, // force non-headless so a window is rendered to Xvfb for x11grab
    fullscreen: opts.fullscreen !== false,
    appMode: opts.appMode !== false,
    reconnectAttempts: parseInt(opts.reconnectAttempts, 10),
    reconnectInitialDelayMs: parseInt(opts.reconnectInitialDelayMs, 10),
    reconnectMaxDelayMs: parseInt(opts.reconnectMaxDelayMs, 10),
    healthIntervalSeconds: parseInt(opts.healthIntervalSeconds, 10),
    autoRefreshSeconds: parseInt(opts.autoRefreshSeconds, 10),
    suppressAutomationBanner: opts.suppressAutomationBanner !== false,
    autoDismissInfobar: !!opts.autoDismissInfobar,
    cropInfobar: parseInt(opts.cropInfobar,10) || 0,
    injectCss: opts.injectCss,
    injectJs: opts.injectJs,
    videoFile: opts.videoFile,
    videoLoop: !!opts.videoLoop,
    overlayLeft: opts.overlayLeft,
    overlayRight: opts.overlayRight,
    citeText: opts.citeText,
    fallbackDemoPage: !!opts.fallbackDemoPage,
    drawMouse: !!opts.drawMouse || (process.env.DRAW_MOUSE === '1' || process.env.DRAW_MOUSE === 'true'),
  });


  // Print early log before heavy startup so tests can assert output.
  if (opts.videoFile) {
    console.log(`Streaming video file '${opts.videoFile}' to ingest '${opts.ingest}' (${opts.width}x${opts.height}@${opts.fps}fps${opts.videoLoop ? ', loop' : ''})`)
  } else {
    console.log(`Streaming page '${opts.url}' to ingest '${opts.ingest}' (${opts.width}x${opts.height}@${opts.fps}fps)`);
  }

  if (process.env.PAGE_STREAM_TEST_MODE) {
    console.log('PAGE_STREAM_TEST_MODE enabled: skipping browser/ffmpeg startup.');
  } else {
    await streamer.start();
    // Set up automatic refresh interval if configured
    if (streamer['opts'].autoRefreshSeconds && streamer['opts'].autoRefreshSeconds > 0) {
      const secs = streamer['opts'].autoRefreshSeconds;
      (streamer as any).autoRefreshTimer = setInterval(() => {
        streamer.refreshPage().catch(err => console.error('Auto-refresh failed', err));
      }, secs * 1000);
      console.log(`Auto-refresh enabled: every ${secs} seconds.`);
    }
  }

  // Refresh on signal
  process.on(opts.refreshSignal, () => {
    streamer.refreshPage().catch(err => console.error('Refresh failed', err));
  });

  const stop = async () => {
    console.log('Stopping...');
    await streamer.stop();
    process.exit(0);
  };
  process.on(opts.gracefulStopSignal, stop);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => { console.error(err); process.exit(1); });
}

async function readFileWithRetry(filePath: string, retries = 5, delayMs = 200): Promise<string> {
  for (let i = 0; i < retries; i++) {
    try {
      return await fs.promises.readFile(filePath, 'utf8');
    } catch (err: any) {
      if (['ENOENT', 'EACCES', 'EMFILE', 'EBUSY'].includes(err.code)) {
        console.error(`Attempt ${i + 1}/${retries} failed for ${filePath}: ${err.message} (code: ${err.code})`);
        if (i < retries - 1) {
          await new Promise(resolve => setTimeout(resolve, delayMs));
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }
  }
  // Unreachable, but added to satisfy TypeScript
  throw new Error(`File not found after ${retries} retries: ${filePath}`);
}
