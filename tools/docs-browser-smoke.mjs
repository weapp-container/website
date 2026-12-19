import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {once} from 'node:events';
import { chromium } from 'playwright';
import { docsPages } from '../website/src/data/docs-pages.mjs';
import inventory from '../website/src/data/api-inventory-v1.json' with { type: 'json' };
import devtoolsRelease from '../website/src/data/devtools-release.json' with { type: 'json' };
import { apiSlug } from '../website/src/data/api-group-meta.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const options = {};
for (let index = 0; index < args.length; index += 2) {
  assert.ok(['--url', '--output'].includes(args[index]) && args[index + 1] && !options[args[index]], 'Invalid docs browser smoke option');
  options[args[index]] = args[index + 1];
}
const base = new URL(options['--url'] || 'http://127.0.0.1:4325');
const output = resolve(options['--output'] || resolve(root, 'artifacts/web/docs-browser'));
await mkdir(output, { recursive: true });
const checks = [];
const record = (name, detail) => checks.push({ name, detail });
const waitForStableLayout = page => page.evaluate(async () => {
  await document.fonts.ready;
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
});
let browser;
let context;
let failure;

try {
  const channel = process.env.SHOWCASE_BROWSER_CHANNEL || 'chrome';
  browser = await chromium.launch({ ...(channel === 'bundled' ? {} : { channel }), headless: true });
  context = await browser.newContext({ viewport: { width: 1365, height: 960 }, reducedMotion: 'reduce', colorScheme: 'light' });
  const page = await context.newPage();
  for (const path of [
    '/', '/guide/', '/platforms/', '/demo/', '/demo/qianfan-du/', '/downloads/',
    '/docs/architecture/',
    '/docs/engineering/sdk-ios/index/',
    ...docsPages.map(item => item.path),
    ...inventory.apis.map(api => `/docs/api/${apiSlug(api.id)}/`),
  ].flatMap(path => [path, `/en${path}`])) {
    const response = await page.goto(new URL(path, base).href, { waitUntil: 'domcontentloaded' });
    assert.equal(response?.status(), 200, `${path} returned ${response?.status()}`);
    assert.ok(await page.locator('h1').count(), `${path} has no page heading`);
    assert.equal(await page.locator('html').getAttribute('lang'), path.startsWith('/en/') ? 'en' : 'zh-CN');
    record('route', path);
  }

  await page.goto(new URL('/docs/', base).href, { waitUntil: 'domcontentloaded' });
  await page.goto(new URL('/downloads/', base).href, { waitUntil: 'domcontentloaded' });
  const downloadBody = await page.locator('body').textContent();
  assert.equal(await page.locator('article[data-platform="macos-arm64"]').count(), 1);
  assert.equal(await page.locator('article[data-platform="macos-x86_64"]').count(), 1);
  assert.equal(await page.locator('a[href*=".tar.gz"], a[href*=".zip"]').count(), 0, 'Download page exposes a portable archive');
  for (const platform of devtoolsRelease.platforms) {
    const platformItem = page.locator(`article[data-platform="${platform.id}"]`);
    assert.equal(await platformItem.count(), 1, `Missing download row for ${platform.id}`);
    assert.equal(await platformItem.locator('.download-installer').getAttribute('href'), platform.installer.url);
    for (const asset of [platform.installer]) {
      const link = page.locator(`a[href="${asset.url}"]`);
      assert.equal(await link.count(), 1, `Missing direct download link for ${asset.filename}`);
      assert.ok((await page.locator('body').textContent()).includes(asset.sha256), `Missing hash for ${asset.filename}`);
    }
  }
  const fallbackContext = await browser.newContext({ viewport: { width: 1365, height: 960 }, reducedMotion: 'reduce', colorScheme: 'light' });
  await fallbackContext.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: undefined });
  });
  const fallbackPage = await fallbackContext.newPage();
  await fallbackPage.goto(new URL('/downloads/', base).href, { waitUntil: 'domcontentloaded' });
  assert.match(await fallbackPage.locator('body').textContent(), /请选择适合你 Mac 处理器的安装包/);
  assert.equal(await fallbackPage.locator('[data-architecture][data-recommended="true"]').count(), 0);
  assert.equal(await fallbackPage.locator('[data-recommendation]:visible').count(), 0);
  await fallbackContext.close();
  const recommendationContext = await browser.newContext({ viewport: { width: 1365, height: 960 }, reducedMotion: 'reduce', colorScheme: 'light' });
  await recommendationContext.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgentData', {
      configurable: true,
      value: {
        platform: 'macOS',
        getHighEntropyValues: async () => ({ architecture: 'arm', bitness: '64' }),
      },
    });
  });
  const recommendationPage = await recommendationContext.newPage();
  await recommendationPage.goto(new URL('/downloads/', base).href, { waitUntil: 'domcontentloaded' });
  await recommendationPage.locator('[data-architecture="macos-arm64"][data-recommended="true"]').waitFor();
  assert.equal(await recommendationPage.locator('[data-architecture="macos-x86_64"][data-recommended="true"]').count(), 0);
  assert.match(await recommendationPage.locator('[data-architecture-status]').textContent(), /macOS arm64/);
  await recommendationContext.close();
  record('download-architecture-recommendation', 'Browsers without architecture hints keep both choices and a reliable Chromium hint marks arm64');
  await page.screenshot({ path: resolve(output, 'downloads-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  const downloadsLayout = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: window.innerWidth }));
  assert.ok(downloadsLayout.width <= downloadsLayout.viewport, `Mobile downloads page overflows horizontally: ${JSON.stringify(downloadsLayout)}`);
  await page.screenshot({ path: resolve(output, 'downloads-mobile.png'), fullPage: true });
  record('download-layout', downloadsLayout);
  await page.setViewportSize({ width: 1365, height: 960 });
  const firstAsset = devtoolsRelease.platforms[0].installer;
  await page.route(firstAsset.url, route => route.fulfill({
    status: 200,
    headers: {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${firstAsset.filename}"`,
    },
    body: 'test archive',
  }));
  const directDownloadPromise = page.waitForEvent('download');
  await page.locator(`a[href="${firstAsset.url}"]`).click();
  const directDownload = await directDownloadPromise;
  assert.equal(directDownload.suggestedFilename(), firstAsset.filename);
  await directDownload.cancel();
  assert.equal(new URL(page.url()).pathname, '/downloads/', 'Direct download navigated away from the website');
  record('direct-devtools-download', firstAsset.filename);

  await page.goto(new URL('/docs/', base).href, { waitUntil: 'domcontentloaded' });
  const desktopSearch = page.locator('#docs-search');
  await desktopSearch.fill('wx.getStorageSync');
  const storageResult = page.locator('#docs-search-results a').filter({ hasText: '本地存储' }).first();
  await storageResult.waitFor({ state: 'visible' });
  assert.match(await storageResult.getAttribute('href'), /\/docs\/api\/wx-storage\//);
  await storageResult.click();
  await page.getByRole('heading', { name: '本地存储' }).waitFor();
  await page.screenshot({ path: resolve(output, 'desktop-api.png'), fullPage: true });
  record('desktop-search', 'wx.getStorageSync opened its API group');

  await page.goto(new URL('/docs/integrations/react-native/', base).href, { waitUntil: 'domcontentloaded' });
  await waitForStableLayout(page);
  const codeBlock = page.locator('.docs-code-block[data-code-language="tsx"]').first();
  const codeColors = () => codeBlock.evaluate(block => ({
    colors: [...new Set([...block.querySelectorAll('code span[style]')].map(token => getComputedStyle(token).color))],
    background: getComputedStyle(block.querySelector('pre')).backgroundColor,
  }));
  const light = await codeColors();
  assert.ok(light.colors.length >= 3, `Light theme code is monochrome: ${JSON.stringify(light)}`);
  await codeBlock.scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(output, 'code-light.png') });
  await page.locator('#theme-toggle').click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  const dark = await codeColors();
  assert.ok(dark.colors.length >= 3, `Dark theme code is monochrome: ${JSON.stringify(dark)}`);
  assert.notDeepEqual(light.colors, dark.colors, 'Code token colors did not change with the theme');
  assert.notEqual(light.background, dark.background, 'Code background did not change with the theme');
  await codeBlock.scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(output, 'code-dark.png') });
  record('syntax-highlighting', { light, dark });

  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base.origin });
  const expectedCode = await codeBlock.locator('code').textContent();
  await codeBlock.getByRole('button', { name: '复制', exact: true }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expectedCode, 'Copied code lost characters or line breaks');
  record('copy-highlighted-code', 'Copied exact source text with original line breaks');
  await page.locator('#theme-toggle').click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');

  await page.goto(new URL('/docs/start/', base).href, { waitUntil: 'domcontentloaded' });
  assert.equal(await page.locator('#docs-content h2').count(), 4, 'Quick start no longer has three steps and next steps');
  assert.ok(!(await page.locator('#docs-content').textContent()).includes('weapp-vite'), 'Quick start requires a specific build framework');
  assert.match(await page.locator('#docs-content code').first().textContent(), /sdk-contract/);
  await page.locator('a[href="/docs/pack/#own-miniapp"]').first().click();
  await page.getByRole('heading', { name: '打包现有小程序' }).waitFor();
  record('independent-quick-start', 'Three steps link to the standalone mini-program packer');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(new URL('/', base).href, { waitUntil: 'domcontentloaded' });
  await waitForStableLayout(page);
  const headerMenu = page.locator('.mobile-menu');
  assert.ok(await headerMenu.isVisible(), 'Mobile global navigation is hidden');
  await headerMenu.locator('summary').click();
  const platformsLink = headerMenu.locator('nav a[href="/platforms/"]');
  await platformsLink.waitFor({ state: 'visible' });
  assert.equal(await platformsLink.textContent(), '全端进展');
  await page.screenshot({ path: resolve(output, 'mobile-navigation.png') });
  const homeLayout = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: window.innerWidth }));
  assert.ok(homeLayout.width <= homeLayout.viewport, `Mobile home overflows horizontally: ${JSON.stringify(homeLayout)}`);
  record('mobile-global-navigation', homeLayout);

  await page.goto(new URL('/docs/', base).href, { waitUntil: 'domcontentloaded' });
  await waitForStableLayout(page);
  await page.locator('.docs-mobile-nav summary').first().click();
  const mobileSearch = page.locator('#docs-search-mobile');
  await mobileSearch.fill('React Native');
  const nativeResult = page.locator('#docs-search-results-mobile a').filter({ hasText: 'React Native SDK 接入' }).first();
  await nativeResult.waitFor({ state: 'visible' });
  await nativeResult.click();
  await page.getByRole('heading', { name: 'React Native SDK 接入' }).waitFor();
  await waitForStableLayout(page);
  const mobileLayout = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: window.innerWidth }));
  assert.ok(mobileLayout.width <= mobileLayout.viewport, `Mobile document overflows horizontally: ${JSON.stringify(mobileLayout)}`);
  await page.screenshot({ path: resolve(output, 'mobile-react-native.png'), fullPage: true });
  record('mobile-search-and-layout', mobileLayout);
  const mobileCode = await page.locator('.docs-code-block[data-code-language="tsx"]').first().evaluate(block => ({
    width: block.getBoundingClientRect().width,
    fontSize: getComputedStyle(block.querySelector('pre')).fontSize,
    colors: new Set([...block.querySelectorAll('code span[style]')].map(token => getComputedStyle(token).color)).size,
  }));
  assert.ok(mobileCode.colors >= 3 && parseFloat(mobileCode.fontSize) >= 12, `Mobile code is not readable: ${JSON.stringify(mobileCode)}`);
  record('mobile-code', mobileCode);

  await page.locator('[data-language-switch]').click();
  await page.waitForURL('**/en/docs/integrations/react-native/');
  assert.ok((await page.locator('h1').textContent()).includes('React Native'));
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  await page.screenshot({path: resolve(output, 'mobile-english.png'), fullPage: true});
  record('mobile-language-switch', page.url());

  await page.setViewportSize({width: 1365, height: 960});
  await page.goto(new URL('/en/docs/', base).href);
  await page.locator('#docs-search').fill('wx.getStorageSync');
  await page.locator('#docs-search-results a[href="/en/docs/api/wx-storage/"]').first().waitFor();
  await page.locator('#docs-search').press('ArrowDown');
  assert.ok(await page.locator('#docs-search-results a').first().evaluate(link => document.activeElement === link));
  await page.keyboard.press('Enter');
  await page.waitForURL('**/en/docs/api/wx-storage/');
  record('english-keyboard-search', page.url());
  await page.screenshot({path: resolve(output, 'desktop-english-api.png'), fullPage: true});
  const englishCode = page.locator('.docs-code-block').first();
  const englishSource = await englishCode.locator('code').textContent();
  await englishCode.getByRole('button', {name: 'Copy', exact: true}).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), englishSource);
  record('english-copy', 'Copied the exact source excerpt');

  await page.locator('#docs-search').fill('unmatched-6b2e8074-translation');
  await page.getByRole('status').filter({hasText: 'No matching documents'}).waitFor();
  await page.locator('#docs-search').press('Escape');
  assert.equal(await page.locator('#docs-search-results').isVisible(), false);
  record('search-no-results-and-escape', 'No-match state is distinct from index failures');

  await page.route('**/en/docs/search-index.json', route => route.fulfill({status: 503, body: 'unavailable'}));
  await page.reload();
  await page.locator('#docs-search').fill('storage');
  await page.getByRole('status').filter({hasText: 'The search index could not be loaded'}).waitFor();
  await page.unroute('**/en/docs/search-index.json');
  record('search-index-failure', 'Index failure is shown explicitly');

  await page.goto(new URL('/docs/start/#prepare-source', base).href);
  await page.locator('[data-language-switch]').click();
  await page.waitForURL('**/en/docs/start/#prepare-source');
  assert.ok(await page.locator('#prepare-source').count());
  record('language-switch-section', page.url());

  await page.goto(new URL('/demo/?device=pixel-7', base).href);
  await page.locator('[data-language-switch]').click();
  await page.waitForURL('**/en/demo/?device=pixel-7');
  record('language-switch-device-query', page.url());
  await page.waitForFunction(() => document.querySelector('iframe')?.contentDocument?.documentElement?.dataset.state === 'ready', null, {timeout: 150000});
  assert.ok(!(await page.locator('iframe').getAttribute('title')).match(/[\u3400-\u9fff]/u));
  assert.equal(await page.locator('.demo-toolbar [role="status"]').textContent(), 'Ready to explore');
  await page.getByRole('button', {name: 'Rotate screen', exact: true}).click();
  await page.waitForFunction(() => {const root = document.querySelector('iframe')?.contentDocument?.documentElement; return root?.dataset.rotation === '90' && root.dataset.inputEnabled === 'true';}, null, {timeout: 30000});
  await page.screenshot({path: resolve(output, 'english-demo.png')});
  const retirement = Promise.all(page.workers().map(worker => once(worker, 'close', {signal: AbortSignal.timeout(15000)})));
  await page.goto(new URL('/en/docs/engineering/sdk-ios/index/', base).href);
  await retirement;
  assert.equal(page.workers().length, 0, 'English demo Worker leaked on navigation');
  assert.match(await page.locator('.docs-source-note a').getAttribute('href'), /\/blob\/[a-f0-9]{40}\/README\.en\.md$/);
  record('english-demo-and-engineering-source', 'Ready status, rotation, Worker cleanup, and pinned engineering source');

  const sitemap = await page.evaluate(async () => {
    const response = await fetch('/sitemap.xml');
    return { status: response.status, body: await response.text() };
  });
  assert.equal(sitemap.status, 200);
  assert.ok(sitemap.body.includes('/docs/api/wx-storage/'));
  record('sitemap', 'API routes are indexed');
} catch (error) {
  failure = error;
} finally {
  const report = {
    status: failure ? 'failed' : 'passed',
    base: base.href,
    browser: { version: browser?.version() || null, headless: true },
    checks,
    error: failure ? String(failure.stack || failure) : undefined,
  };
  await writeFile(resolve(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  try {await context?.close();} finally {await browser?.close();}
}

if (failure) {
  console.error(failure);
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ status: 'passed', base: base.href, checks: checks.length, output }));
}
