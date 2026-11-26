// P204 · 学生「AI答题」题库守卫。
//
// 覆盖：
//   · schema 7 张表 + MySQL 迁移文件 + 前端入口/路由/菜单/三语 key；
//   · 平台端 CSV 导入 dry-run / 正式导入 / 权限边界；
//   · 学生端取题不泄漏答案、判分、进度、错题本、断点续答、错题重做、结果页；
//   · 重新导入幂等 + 下架/重新发布。
//
// 跑法：node scripts/p204-quiz-bank.mjs（acceptance-suite 会自动发现）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = process.cwd();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-kids-p204-quiz-'));
const dbPath = path.join(temp, 'platform.db');
// 数据层 / 服务子进程必须读**同一个库**（验收套件会给脚本另设 PLATFORM_DB_PATH，这里硬设自己的）。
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
const port = 18960;
const base = `http://127.0.0.1:${port}`;
let failures = 0;
const checks = [];

const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const fixtureCsv = read('scripts/fixtures/quiz-sample.csv');

function check(name, fn) {
  try {
    fn();
    checks.push({ name, pass: true });
    console.log(`✓ ${name}`);
  } catch (error) {
    failures += 1;
    checks.push({ name, pass: false, error: error.message });
    console.error(`✗ ${name} — ${error.message}`);
  }
}

async function step(name, fn) {
  try {
    await fn();
    checks.push({ name, pass: true });
    console.log(`✓ ${name}`);
  } catch (error) {
    failures += 1;
    checks.push({ name, pass: false, error: error.message });
    console.error(`✗ ${name} — ${error.message}`);
  }
}

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (code) => (code ? reject(new Error(err || out)) : resolve(out)));
  });
}

async function api(pathname, { method = 'GET', token, body } = {}) {
  const response = await fetch(`${base}${pathname}`, {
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

async function uploadCsv(token, { dryRun, packageId = '' } = {}) {
  const form = new FormData();
  form.append('file', new Blob([fixtureCsv], { type: 'text/csv' }), 'quiz-sample.csv');
  form.append('title', 'AI答题测试题库');
  if (packageId) form.append('packageId', packageId);
  const response = await fetch(`${base}/api/admin/quizzes/import?dryRun=${dryRun ? 1 : 0}`, {
    method: 'POST',
    body: form,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, data: payload?.data ?? payload, raw: payload };
}

let server = null;
try {
  // ── 静态口径 ────────────────────────────────────────────────────────────
  const schema = read('packages/database/src/schema.js');
  for (const table of ['quiz_packages', 'quiz_levels', 'quiz_questions', 'quiz_attempts', 'quiz_attempt_answers', 'quiz_question_progress', 'quiz_level_progress']) {
    check(`schema 有 ${table}`, () => assert.match(schema, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`)));
  }
  check('schema 有题目答案哈希唯一索引', () => assert.match(schema, /idx_quiz_questions_hash/));
  check('MySQL 迁移包含 7 张表', () => {
    const sql = read('deploy/production/migrate/51-quiz-bank-mysql.sql');
    for (const table of ['quiz_packages', 'quiz_levels', 'quiz_questions', 'quiz_attempts', 'quiz_attempt_answers', 'quiz_question_progress', 'quiz_level_progress']) {
      assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`));
    }
  });
  check('MySQL 迁移 52 有答题分类', () => {
    const sql = read('deploy/production/migrate/52-quiz-categories-mysql.sql');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS quiz_categories/);
    assert.match(sql, /ALTER TABLE quiz_levels ADD COLUMN category_id/);
  });
  check('student 路由挂载 quiz', () => {
    const source = read('apps/server/src/routes/student.js');
    assert.match(source, /handleStudentQuiz/);
    assert.match(source, /pathname\.slice\('\/api\/student'\.length\)/);
  });
  check('admin 路由挂载 quizzes', () => {
    assert.match(read('apps/server/src/routes/adminOrg.js'), /handleQuizzes/);
    assert.match(read('apps/server/src/lib.js'), /'\/api\/admin\/quizzes', 'ADMIN_COURSES'/);
  });
  check('admin 前端有路由与导航', () => {
    assert.match(read('apps/admin/src/main.jsx'), /path="\/quizzes"/);
    assert.match(read('apps/admin/src/shared.jsx'), /label: 'AI答题'/);
  });
  check('后台有逐题编辑端点', () => {
    const source = read('apps/server/src/routes/admin/quizzes.js');
    assert.match(source, /questionMatch/);
    assert.match(source, /QUIZ_QUESTION_UPDATE/);
  });
  check('website 有 /quiz 路由、账号菜单、守卫', () => {
    const source = read('apps/website/src/main.jsx');
    assert.match(source, /path='\/quiz'/);
    assert.match(source, /account\.menuQuiz/);
    assert.match(source, /loc\.pathname\.startsWith\('\/quiz'\)/);
    assert.match(source, /QuizEntryCard/);
  });
  check('shared 课程中心接受 quizEntry', () => assert.match(read('packages/shared/src/classroom.jsx'), /quizEntry/));
  check('三语 locale 都有 account.menuQuiz / meta.quiz', () => {
    for (const file of ['zh-CN', 'zh-TW', 'en']) {
      const messages = JSON.parse(read(`apps/website/src/locales/${file}.json`));
      assert.ok(messages['account.menuQuiz'], `${file} 缺 account.menuQuiz`);
      assert.ok(messages['meta.quiz'], `${file} 缺 meta.quiz`);
    }
  });

  // ── 起临时库 + 真服务 ────────────────────────────────────────────────────
  await run(['packages/database/src/db.js', '--init']);
  await run(['packages/database/src/seed.js']);
  server = spawn(process.execPath, ['apps/server/src/index.js'], { cwd: root, env: { ...env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverLog = '';
  server.stdout.on('data', (chunk) => { serverLog += chunk; });
  server.stderr.on('data', (chunk) => { serverLog += chunk; });
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(`${base}/health`)).ok) break; } catch { /* 还在起 */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (i === 99) throw new Error(`服务没起来：${serverLog.slice(-1200)}`);
  }

  const admin = await login('root', 'admin123');
  const student = await login('student-1', 'study123');
  const orgAdmin = await login('org-admin', 'org123');

  // ── 权限边界 ────────────────────────────────────────────────────────────
  await step('机构管理员不能访问题库管理', async () => {
    const result = await api('/api/admin/quizzes', { token: orgAdmin.token });
    assert.equal(result.status, 403);
  });
  await step('学生不能访问题库管理', async () => {
    const result = await api('/api/admin/quizzes', { token: student.token });
    assert.equal(result.status, 403);
  });

  // ── 导入 dry-run / 正式导入 ──────────────────────────────────────────────
  let packageId = '';
  await step('CSV dry-run 返回 3 个课题 / 7 道题', async () => {
    const preview = await uploadCsv(admin.token, { dryRun: true });
    assert.equal(preview.status, 200, JSON.stringify(preview.raw));
    assert.equal(preview.data.valid, true);
    assert.equal(preview.data.levelCount, 3);
    assert.equal(preview.data.questionCount, 7);
    const list = await api('/api/admin/quizzes', { token: admin.token });
    assert.equal(list.data.items.length, 0, 'dry-run 不应写库');
  });
  await step('正式导入成功', async () => {
    const imported = await uploadCsv(admin.token, { dryRun: false });
    assert.equal(imported.status, 200, JSON.stringify(imported.raw));
    assert.equal(imported.data.levelCount, 3);
    assert.equal(imported.data.questionCount, 7);
    packageId = imported.data.packageId;
    assert.ok(packageId);
    const list = await api('/api/admin/quizzes', { token: admin.token });
    assert.equal(list.data.items.length, 1);
    assert.equal(list.data.items[0].questionCount, 7);
  });
  await step('平台详情含答案与解析', async () => {
    const detail = await api(`/api/admin/quizzes/${packageId}`, { token: admin.token });
    assert.equal(detail.status, 200);
    assert.equal(detail.data.levels.length, 3);
    assert.equal(detail.data.categories.length, 2);
    assert.deepEqual(detail.data.categories.map((item) => item.name).sort(), ['创作', '编程']);
    assert.ok(detail.data.levels[0].questions[0].answerDisplay);
    assert.ok(detail.data.levels[0].questions[0].explanation);
  });
  await step('重新导入同一份 CSV 幂等', async () => {
    const again = await uploadCsv(admin.token, { dryRun: false, packageId });
    assert.equal(again.status, 200);
    assert.equal(again.data.questionCount, 7);
    const detail = await api(`/api/admin/quizzes/${packageId}`, { token: admin.token });
    assert.equal(detail.data.levels.length, 3);
  });

  // ── 学生端 ──────────────────────────────────────────────────────────────
  await step('学生总览 / 课包 / 课题', async () => {
    const overview = await api('/api/student/quiz/overview', { token: student.token });
    assert.equal(overview.status, 200);
    assert.equal(overview.data.packages.length, 1);
    assert.equal(overview.data.summary.levelCount, 3);
    assert.equal(overview.data.summary.questionCount, 7);
    const detail = await api(`/api/student/quiz/packages/${packageId}`, { token: student.token });
    assert.equal(detail.status, 200);
    assert.equal(detail.data.levels.length, 3);
    assert.equal(detail.data.categories.length, 2);
    assert.deepEqual(detail.data.categories.map((item) => item.name).sort(), ['创作', '编程']);
    assert.equal(detail.data.categories.find((item) => item.name === '创作').levelCount, 2);
    assert.equal(detail.data.categories.find((item) => item.name === '编程').levelCount, 1);
    assert.ok(!('questions' in detail.data.levels[0]), '学生课包详情不应下发题目');
  });

  let attemptId = '';
  let firstAttemptQuestions = [];
  await step('开始答题，未答题不下发答案/解析', async () => {
    const detail = await api(`/api/student/quiz/packages/${packageId}`, { token: student.token });
    const levelId = detail.data.levels.find((item) => item.unitCode === 'C01').id;
    const started = await api(`/api/student/quiz/levels/${levelId}/attempts`, { method: 'POST', token: student.token, body: {} });
    assert.equal(started.status, 200);
    attemptId = started.data.attemptId;
    const attempt = await api(`/api/student/quiz/attempts/${attemptId}`, { token: student.token });
    assert.equal(attempt.status, 200);
    assert.equal(attempt.data.questions.length, 4);
    firstAttemptQuestions = attempt.data.questions;
    for (const question of attempt.data.questions) {
      assert.equal(question.answered, false);
      assert.ok(!Object.hasOwn(question, 'correctAnswer'), '未答题不能带 correctAnswer');
      assert.ok(!Object.hasOwn(question, 'explanation'), '未答题不能带 explanation');
    }
  });

  async function answer(questionId, value) {
    return api(`/api/student/quiz/attempts/${attemptId}/answers/${questionId}`, { method: 'PUT', token: student.token, body: { answer: value } });
  }

  await step('单选答对 + 多选答错 + 判断/填空答对', async () => {
    const [single, multiple, judge, fill] = firstAttemptQuestions;
    const first = await answer(single.id, { value: 'C' });
    assert.equal(first.status, 200);
    assert.equal(first.data.isCorrect, true);
    assert.ok(first.data.correctAnswerDisplay);
    assert.ok(first.data.explanation);
    assert.equal(first.data.attempt.answeredCount, 1);

    const second = await answer(multiple.id, { values: ['A'] });
    assert.equal(second.status, 200);
    assert.equal(second.data.isCorrect, false);

    const third = await answer(judge.id, { value: '×' });
    assert.equal(third.status, 200);
    assert.equal(third.data.isCorrect, true);

    const fourth = await answer(fill.id, { text: 'AI' });
    assert.equal(fourth.status, 200);
    assert.equal(fourth.data.isCorrect, true);
    assert.equal(fourth.data.completed, true);
    assert.equal(fourth.data.attempt.status, 'COMPLETED');
    assert.equal(fourth.data.attempt.answeredCount, 4);
    assert.equal(fourth.data.attempt.correctCount, 3);
  });

  await step('重复提交同一题幂等', async () => {
    const [single] = firstAttemptQuestions;
    const repeated = await answer(single.id, { value: 'A' });
    assert.equal(repeated.status, 200);
    assert.equal(repeated.data.isCorrect, true, '已落库的作答应原样返回，不被覆盖');
  });

  await step('断点续答返回已答状态', async () => {
    const resumed = await api(`/api/student/quiz/attempts/${attemptId}`, { token: student.token });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.data.attempt.status, 'COMPLETED');
    assert.equal(resumed.data.questions.filter((item) => item.answered).length, 4);
    assert.ok(resumed.data.questions.every((item) => item.correctAnswerDisplay));
  });

  await step('结果页 75% 且错题 1 道', async () => {
    const result = await api(`/api/student/quiz/attempts/${attemptId}/result`, { token: student.token });
    assert.equal(result.status, 200);
    assert.equal(result.data.summary.answered, 4);
    assert.equal(result.data.summary.correct, 3);
    assert.equal(result.data.summary.wrong, 1);
    assert.equal(result.data.summary.accuracy, 75);
    assert.equal(result.data.wrongQuestions.length, 1);
  });

  await step('错题本 1 道，重做答对后移出', async () => {
    const wrongBook = await api(`/api/student/quiz/wrong-book?packageId=${packageId}`, { token: student.token });
    assert.equal(wrongBook.status, 200);
    assert.equal(wrongBook.data.count, 1);
    const wrongAttempt = await api(`/api/student/quiz/packages/${packageId}/attempts`, { method: 'POST', token: student.token, body: { mode: 'WRONG' } });
    assert.equal(wrongAttempt.status, 200);
    const wrongDetail = await api(`/api/student/quiz/attempts/${wrongAttempt.data.attemptId}`, { token: student.token });
    assert.equal(wrongDetail.data.questions.length, 1);
    const question = wrongDetail.data.questions[0];
    const fixed = await api(`/api/student/quiz/attempts/${wrongAttempt.data.attemptId}/answers/${question.id}`, {
      method: 'PUT', token: student.token, body: { answer: { values: ['A', 'B', 'D'] } },
    });
    assert.equal(fixed.status, 200);
    assert.equal(fixed.data.isCorrect, true);
    const after = await api(`/api/student/quiz/wrong-book?packageId=${packageId}`, { token: student.token });
    assert.equal(after.data.count, 0);
  });

  await step('后台逐题编辑：改解析不动进度，改答案重置该题进度', async () => {
    const detail = await api(`/api/admin/quizzes/${packageId}`, { token: admin.token });
    const p01 = detail.data.levels.find((item) => item.unitCode === 'P01');
    const p01Question = p01.questions[0];
    const explanationEdit = await api(`/api/admin/quizzes/questions/${p01Question.id}`, {
      method: 'PUT', token: admin.token,
      body: {
        type: p01Question.type,
        stem: p01Question.stem,
        options: p01Question.options,
        answer: p01Question.answer,
        explanation: '编辑后的解析',
        knowledgePoint: p01Question.knowledgePoint,
        sourcePaper: p01Question.sourcePaper,
      },
    });
    assert.equal(explanationEdit.status, 200, JSON.stringify(explanationEdit.raw));
    assert.equal(explanationEdit.data.progressReset, false);
    assert.match(explanationEdit.data.question.explanation, /编辑后的解析/);

    const c01 = detail.data.levels.find((item) => item.unitCode === 'C01');
    const multi = c01.questions.find((item) => item.type === 'MULTIPLE');
    const answerEdit = await api(`/api/admin/quizzes/questions/${multi.id}`, {
      method: 'PUT', token: admin.token,
      body: {
        type: multi.type,
        stem: multi.stem,
        options: multi.options,
        answer: { values: ['A', 'B'] },
        explanation: multi.explanation,
        knowledgePoint: multi.knowledgePoint,
        sourcePaper: multi.sourcePaper,
      },
    });
    assert.equal(answerEdit.status, 200, JSON.stringify(answerEdit.raw));
    assert.equal(answerEdit.data.progressReset, true);

    const after = await api(`/api/student/quiz/packages/${packageId}`, { token: student.token });
    const c01After = after.data.levels.find((item) => item.unitCode === 'C01');
    assert.equal(c01After.progress.answered, 3, '改答案后该题进度应从已答里移除');
    const wrongBook = await api(`/api/student/quiz/wrong-book?packageId=${packageId}`, { token: student.token });
    assert.equal(wrongBook.data.count, 0);
  });

  await step('后台逐题编辑校验非法输入', async () => {
    const detail = await api(`/api/admin/quizzes/${packageId}`, { token: admin.token });
    const question = detail.data.levels[0].questions[0];
    const bad = await api(`/api/admin/quizzes/questions/${question.id}`, {
      method: 'PUT', token: admin.token,
      body: { type: question.type, stem: '', options: question.options, answer: question.answer },
    });
    assert.equal(bad.status, 400);
  });

  await step('后台分类 CRUD + 课题归类', async () => {
    const detail = await api(`/api/admin/quizzes/${packageId}`, { token: admin.token });
    const p01 = detail.data.levels.find((item) => item.unitCode === 'P01');
    const created = await api(`/api/admin/quizzes/${packageId}/categories`, {
      method: 'POST', token: admin.token, body: { name: '综合' },
    });
    assert.equal(created.status, 200, JSON.stringify(created.raw));
    const categoryId = created.data.category.id;
    const assigned = await api(`/api/admin/quizzes/levels/${p01.id}`, {
      method: 'PUT', token: admin.token, body: { categoryId },
    });
    assert.equal(assigned.status, 200, JSON.stringify(assigned.raw));
    assert.equal(assigned.data.level.category_id, categoryId);

    const studentDetail = await api(`/api/student/quiz/packages/${packageId}`, { token: student.token });
    assert.deepEqual(studentDetail.data.categories.map((item) => item.name).sort(), ['创作', '综合']);
    assert.equal(studentDetail.data.levels.find((item) => item.unitCode === 'P01').categoryName, '综合');

    const renamed = await api(`/api/admin/quizzes/categories/${categoryId}`, {
      method: 'PUT', token: admin.token, body: { name: '进阶', sort: 3 },
    });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.raw));
    const renamedStudent = await api(`/api/student/quiz/packages/${packageId}`, { token: student.token });
    assert.ok(renamedStudent.data.categories.some((item) => item.name === '进阶'));

    const blockedDelete = await api(`/api/admin/quizzes/categories/${categoryId}`, { method: 'DELETE', token: admin.token });
    assert.equal(blockedDelete.status, 409, '有课题的分类不能直接删');

    const p01Category = (await api(`/api/admin/quizzes/${packageId}`, { token: admin.token })).data.categories.find((item) => item.name === '编程');
    await api(`/api/admin/quizzes/levels/${p01.id}`, { method: 'PUT', token: admin.token, body: { categoryId: p01Category.id } });
    const deleted = await api(`/api/admin/quizzes/categories/${categoryId}`, { method: 'DELETE', token: admin.token });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.raw));
  });

  await step('下架后学生不可见，重新发布后恢复', async () => {
    const archived = await api(`/api/admin/quizzes/${packageId}/archive`, { method: 'POST', token: admin.token });
    assert.equal(archived.status, 200);
    const empty = await api('/api/student/quiz/overview', { token: student.token });
    assert.equal(empty.data.packages.length, 0);
    const published = await api(`/api/admin/quizzes/${packageId}/publish`, { method: 'POST', token: admin.token });
    assert.equal(published.status, 200);
    const restored = await api('/api/student/quiz/overview', { token: student.token });
    assert.equal(restored.data.packages.length, 1);
  });
} catch (error) {
  failures += 1;
  console.error('✗ 守卫执行失败 —', error?.stack || error?.message || error);
} finally {
  if (server) {
    server.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* Windows 上偶发 EPERM，不影响结论 */ }
  const passed = checks.filter((item) => item.pass).length;
  console.log(`\nP204：${passed}/${checks.length} 项通过${failures ? `，${failures} 项失败` : ''}`);
  if (failures) process.exitCode = 1;
}
