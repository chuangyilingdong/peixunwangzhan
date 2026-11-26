// P205 · 学生「AI答题」浏览器守卫。
//
// 与 p204 的分工：p204 钉接口/数据库/权限；这一道钉**页面真的能用**：
//   · /learn 的「AI答题」卡片在、点得进 /quiz；
//   · 账号下拉顺序是 我的课程 → 我的答题 → 我的主页 → 账号安全；
//   · /quiz → 课题 → 答题器 → 提交 → 解析；刷新后进度还在；
//   · 未登录访问 /quiz 落到学生登录；
//   · 移动端无横向溢出，抽屉里有「我的答题」；
//   · 零 console/page error，零 /api/student/runtime/* 请求。
//
// ⚠️ 自己构建 apps/website（reuse dist 会验到旧页面）。
// ⚠️ 用真服务 + 真库 + 真登录；不桩接口，避免“桩绿了、真接口红”。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const root = process.cwd();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-kids-p205-quiz-'));
const dbPath = path.join(temp, 'platform.db');
process.env.PLATFORM_DATA_DIR = temp;
process.env.PLATFORM_DB_PATH = dbPath;
const env = {
  ...process.env,
  PLATFORM_DATA_DIR: temp,
  PLATFORM_DB_PATH: dbPath,
  DEPLOYMENT_MODE: 'development',
  AI_PROVIDER: 'local-mock',
  AI_PROVIDER_API_KEY: '',
};
const apiPort = 18961;

const run = (args) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  child.on('close', (code) => (code ? reject(new Error(err || out)) : resolve(out)));
});

async function api(pathname, { method = 'GET', token, body } = {}) {
  const response = await fetch(`http://127.0.0.1:${apiPort}${pathname}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, data: payload?.data ?? payload, raw: payload };
}

async function login(loginName, password) {
  const result = await api('/api/auth/login', { method: 'POST', body: { login: loginName, password } });
  assert.equal(result.status, 200, `${loginName} 登录失败：${JSON.stringify(result.raw)}`);
  return result.data;
}

async function uploadCsv(token) {
  const csv = fs.readFileSync(path.join(root, 'scripts/fixtures/quiz-sample.csv'), 'utf8');
  const form = new FormData();
  form.append('file', new Blob([csv], { type: 'text/csv' }), 'quiz-sample.csv');
  form.append('title', 'AI答题测试题库');
  const response = await fetch(`http://127.0.0.1:${apiPort}/api/admin/quizzes/import?dryRun=0`, {
    method: 'POST',
    body: form,
    headers: { authorization: `Bearer ${token}` },
  });
  const payload = await response.json().catch(() => ({}));
  assert.equal(response.status, 200, JSON.stringify(payload));
  return payload?.data ?? payload;
}

// 静态 dist + /api 反代（与 page-shot 的做法一致；不引第三方依赖）。
function startWeb(apiTarget) {
  const dist = path.join(root, 'apps/website/dist');
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.webp': 'image/webp' };
  const server = http.createServer((request, response) => {
    if (request.url.startsWith('/api/')) {
      const proxy = http.request({ host: '127.0.0.1', port: apiTarget, path: request.url, method: request.method, headers: request.headers }, (proxyResponse) => {
        response.writeHead(proxyResponse.statusCode || 502, proxyResponse.headers);
        proxyResponse.pipe(response);
      });
      proxy.on('error', () => { response.writeHead(502); response.end('proxy error'); });
      request.pipe(proxy);
      return;
    }
    const url = new URL(request.url, 'http://127.0.0.1');
    let file = path.join(dist, decodeURIComponent(url.pathname));
    if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, 'index.html');
    response.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
    response.end(fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

const checks = [];
async function check(name, fn) {
  try {
    await fn();
    checks.push({ name, pass: true });
    console.log(`✓ ${name}`);
  } catch (error) {
    checks.push({ name, pass: false, error: error.message });
    console.error(`✗ ${name} — ${error.message}`);
    throw error;
  }
}

let server = null;
let web = null;
let browser = null;
try {
  // 1) 真库 + 真服务 + 导题库
  await run(['packages/database/src/db.js', '--init']);
  await run(['packages/database/src/seed.js']);
  server = spawn(process.execPath, ['apps/server/src/index.js'], { cwd: root, env: { ...env, PORT: String(apiPort) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverLog = '';
  server.stdout.on('data', (chunk) => { serverLog += chunk; });
  server.stderr.on('data', (chunk) => { serverLog += chunk; });
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(`http://127.0.0.1:${apiPort}/health`)).ok) break; } catch { /* 还在起 */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (i === 99) throw new Error(`服务没起来：${serverLog.slice(-1200)}`);
  }
  const admin = await login('root', 'admin123');
  const student = await login('student-1', 'study123');
  const imported = await uploadCsv(admin.token);
  assert.ok(imported.packageId);

  // 2) 构建网站 + 静态服务
  await run(['node_modules/vite/bin/vite.js', 'build', 'apps/website', '--config', 'apps/website/vite.config.mjs']);
  web = await startWeb(apiPort);

  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true,
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const session = JSON.stringify({ token: student.token, expiresAt: student.expiresAt || null, user: student.user, organization: student.organization || null });
  await context.addInitScript((value) => {
    window.localStorage.setItem('ai-kids-platform.session.v1.student', value);
  }, session);
  const page = await context.newPage();
  const errors = [];
  const runtimeCalls = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', (request) => { if (request.url().includes('/api/student/runtime/')) runtimeCalls.push(request.url()); });

  // 3) /learn 的 AI答题 卡片
  await page.goto(`${web.base}/learn`, { waitUntil: 'networkidle' });
  await check('/learn 出现 AI答题 卡片', async () => {
    await page.waitForSelector('.quiz-entry-card', { timeout: 10000 });
    const text = await page.locator('.quiz-entry-card').innerText();
    assert.match(text, /AI答题/);
    assert.match(text, /题/);
  });

  // 4) 账号下拉顺序
  await check('账号下拉顺序：我的课程 → 我的答题 → 我的主页 → 账号安全', async () => {
    await page.locator('.header-user').click();
    await page.waitForSelector('.student-dropdown-menu');
    const labels = await page.locator('.student-dropdown-menu .menu-label').allInnerTexts();
    assert.deepEqual(labels, ['我的课程', '我的答题', '我的主页', '账号安全', '退出登录']);
    await page.keyboard.press('Escape');
  });

  // 5) /learn 的卡片：只有一套题库时直接进课题列表
  await page.locator('.quiz-entry-card').click();
  await page.waitForURL(/\/quiz\/packages\//, { timeout: 10000 });
  await check('AI答题卡片直接进入唯一题库的课题页', async () => {
    await page.waitForSelector('.quiz-level-card', { timeout: 10000 });
    assert.ok(await page.locator('.quiz-level-card').count() >= 2);
  });

  // 5b) 「我的答题」总览（账号下拉的落地页）
  await page.goto(`${web.base}/quiz`, { waitUntil: 'networkidle' });
  await check('/quiz 显示题库与进度', async () => {
    await page.waitForSelector('.quiz-package-card');
    const text = await page.locator('.quiz-package-card').innerText();
    assert.match(text, /3 个课题/);
    assert.match(text, /7 道题/);
  });

  // 6) 课包 → 课题 → 答题器
  await page.getByRole('link', { name: '进入题库' }).click();
  await page.waitForURL(/\/quiz\/packages\//, { timeout: 10000 });
  await check('课题页按创作/编程分组', async () => {
    await page.waitForSelector('.quiz-level-card', { timeout: 10000 });
    const text = await page.locator('.quiz-page').innerText();
    assert.match(text, /创作/);
    assert.match(text, /编程/);
    assert.ok(await page.locator('.quiz-level-card').count() >= 2);
  });

  await check('分类筛选可快速切换创作/编程', async () => {
    await page.waitForSelector('.quiz-category-filter');
    const labels = await page.locator('.quiz-category-filter button').allInnerTexts();
    assert.ok(labels.some((item) => item.includes('全部')));
    assert.ok(labels.some((item) => item.includes('创作')));
    assert.ok(labels.some((item) => item.includes('编程')));
    await page.getByRole('tab', { name: /编程/ }).click();
    await page.waitForTimeout(200);
    assert.equal(await page.locator('.quiz-level-card').count(), 1);
    assert.match(await page.locator('.quiz-level-card').innerText(), /P01/);
    await page.getByRole('tab', { name: /创作/ }).click();
    await page.waitForTimeout(200);
    assert.equal(await page.locator('.quiz-level-card').count(), 2);
    assert.match(await page.locator('.quiz-level-card').first().innerText(), /C01/);
    await page.getByRole('tab', { name: /全部/ }).click();
    await page.waitForTimeout(200);
    assert.equal(await page.locator('.quiz-level-card').count(), 3);
  });

  await check('课题页「返回我的课程」一次点击即可返回', async () => {
    await page.getByRole('link', { name: '返回我的课程' }).click();
    await page.waitForURL(/\/learn$/, { timeout: 10000 });
    assert.match(await page.locator('h1').innerText(), /我的课程/);
  });

  // 回到课题页继续答题
  await page.goto(`${web.base}/quiz`, { waitUntil: 'networkidle' });
  await page.getByRole('link', { name: '进入题库' }).click();
  await page.waitForURL(/\/quiz\/packages\//, { timeout: 10000 });
  await page.waitForSelector('.quiz-level-card', { timeout: 10000 });

  await page.locator('.quiz-level-card button').first().click();
  await page.waitForURL(/\/quiz\/attempts\//, { timeout: 15000 });
  await check('答题器渲染题目，未答前不显示解析', async () => {
    await page.waitForSelector('.quiz-question-card');
    const text = await page.locator('.quiz-question-card').innerText();
    assert.match(text, /单选|多选|判断|填空/);
    assert.ok(!text.includes('解析：'));
  });

  await check('提交答案后显示对错与解析', async () => {
    await page.locator('.quiz-option').nth(2).click();
    await page.getByRole('button', { name: '提交答案' }).click();
    await page.waitForSelector('.quiz-feedback', { timeout: 10000 });
    const text = await page.locator('.quiz-feedback').innerText();
    assert.match(text, /回答正确|回答错误/);
    assert.match(text, /解析：/);
  });

  await check('刷新后进度保留，上一题仍显示反馈', async () => {
    await page.reload();
    await page.waitForSelector('.quiz-question-card');
    const header = await page.locator('.quiz-player-count').innerText();
    assert.match(header, /1\s*\/\s*4/);
    await page.getByRole('button', { name: '上一题' }).click();
    await page.waitForSelector('.quiz-feedback', { timeout: 10000 });
    assert.equal(await page.locator('.quiz-feedback').count(), 1);
  });

  await check('答完题退出后，「返回我的课程」一次点击即可返回', async () => {
    await page.getByRole('link', { name: /退出/ }).click();
    await page.waitForURL(/\/quiz\/packages\//, { timeout: 10000 });
    await page.waitForSelector('.quiz-level-card', { timeout: 10000 });
    await page.getByRole('link', { name: '返回我的课程' }).click();
    await page.waitForURL(/\/learn$/, { timeout: 10000 });
    assert.match(await page.locator('h1').innerText(), /我的课程/);
  });

  await check('零 console/page error、零 runtime 请求', async () => {
    assert.deepEqual(errors, []);
    assert.deepEqual(runtimeCalls, []);
  });

  // 7) 未登录守卫
  await check('未登录 /quiz 落到学生登录', async () => {
    const anon = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const anonPage = await anon.newPage();
    await anonPage.goto(`${web.base}/quiz`, { waitUntil: 'networkidle' });
    await anonPage.waitForURL(/\/login\?as=student/, { timeout: 10000 });
    await anon.close();
  });

  // 8) 移动端
  await check('移动端无横向溢出，抽屉里有我的答题', async () => {
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await mobile.addInitScript((value) => { window.localStorage.setItem('ai-kids-platform.session.v1.student', value); }, session);
    const mobilePage = await mobile.newPage();
    await mobilePage.goto(`${web.base}/quiz`, { waitUntil: 'networkidle' });
    const overflow = await mobilePage.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
    assert.ok(overflow.scrollWidth <= overflow.innerWidth + 1, `横向溢出 ${overflow.scrollWidth}>${overflow.innerWidth}`);
    await mobilePage.goto(`${web.base}/learn`, { waitUntil: 'networkidle' });
    await mobilePage.locator('.site-burger').click();
    await mobilePage.waitForTimeout(400);
    await mobilePage.locator('.site-menu-login .header-user').click();
    await mobilePage.waitForSelector('.site-menu-login .student-dropdown-menu', { state: 'visible', timeout: 10000 });
    assert.ok(await mobilePage.locator('.site-menu-login').getByText('我的答题').count() > 0);
    await mobile.close();
  });
} catch (error) {
  console.error('✗ P205 中止 —', error?.stack || error?.message || error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  if (web) await new Promise((resolve) => web.server.close(resolve));
  if (server) {
    server.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* Windows 偶发 EPERM */ }
  const passed = checks.filter((item) => item.pass).length;
  console.log(`\nP205：${passed}/${checks.length} 项通过${process.exitCode ? '（有失败）' : ''}`);
}
