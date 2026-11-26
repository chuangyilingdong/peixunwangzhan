// 平台管理端「AI答题」：题库列表/详情、CSV 导入（dry-run + 正式）、上下架。
//
// 权限：ADMIN_COURSES（与课包/课程编排同一个业务域，见 lib.js 的路径权限表）。
// 导入用 multipart CSV：不引入 xlsx 解析依赖，Excel 另存为 CSV 即可。
import { createHash } from 'node:crypto';
import { aq, arow, arows, atransaction } from '@platform/database';
import { audit, errors, id, json, nowIso, parseJson, requireRole } from '../../lib.js';
import { parseMultipartFormData } from '../../services/fileUploadSecurity.js';
import { answerDisplay, judgeOptions, normalizeCorrectAnswer, normalizeQuizType, normalizeStem } from '../../services/quizGrading.js';
import { importQuizCsv, parseQuizCsv } from '../../services/quizImport.js';

const MAX_CSV_BYTES = 8 * 1024 * 1024;

function decode(value) {
  try { return decodeURIComponent(String(value)); } catch { return String(value); }
}

function serializePackage(row) {
  return {
    id: row.id,
    title: row.title,
    description: row.description || '',
    status: row.status,
    levelCount: Number(row.level_count || 0),
    questionCount: Number(row.question_count || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    publishedAt: row.published_at || null,
  };
}

function serializeQuestion(row) {
  const options = parseJson(row.options, []);
  const type = normalizeQuizType(row.type) || row.type;
  const correct = normalizeCorrectAnswer(type, parseJson(row.answer, {}));
  return {
    id: row.id,
    levelId: row.level_id,
    type,
    stem: row.stem,
    options,
    answer: correct,
    answerDisplay: answerDisplay(type, correct, options),
    explanation: row.explanation || '',
    knowledgePoint: row.knowledge_point || '',
    sourcePaper: row.source_paper || '',
    sort: Number(row.sort || 0),
    status: row.status,
  };
}

async function loadPackage(packageId) {
  const row = await arow(`SELECT * FROM quiz_packages WHERE id=? AND owner_type='PLATFORM'`, [packageId]);
  if (!row) throw errors.notFound('答题课包不存在', 'QUIZ_PACKAGE_NOT_FOUND');
  return row;
}

async function listPackages() {
  const rows = await arows(`SELECT * FROM quiz_packages WHERE owner_type='PLATFORM' ORDER BY created_at DESC, title`);
  return { items: rows.map(serializePackage) };
}

async function packageDetail(packageId) {
  const pkg = await loadPackage(packageId);
  const levels = await arows('SELECT * FROM quiz_levels WHERE package_id=? ORDER BY sort, unit_code', [packageId]);
  const categories = await arows('SELECT * FROM quiz_categories WHERE package_id=? ORDER BY sort, name', [packageId]);
  const categoryById = new Map(categories.map((item) => [item.id, item]));
  const categoryByName = new Map(categories.map((item) => [item.name, item]));
  const questions = await arows('SELECT * FROM quiz_questions WHERE package_id=? ORDER BY level_id, sort, id', [packageId]);
  const byLevel = new Map();
  for (const question of questions) {
    if (!byLevel.has(question.level_id)) byLevel.set(question.level_id, []);
    byLevel.get(question.level_id).push(serializeQuestion(question));
  }
  return {
    package: serializePackage(pkg),
    categories: categories.map((category) => ({
      id: category.id,
      name: category.name,
      sort: Number(category.sort || 0),
      levelCount: levels.filter((level) => level.category_id === category.id).length,
    })),
    levels: levels.map((level) => {
      const category = categoryById.get(level.category_id) || categoryByName.get(level.product_line) || null;
      return {
        id: level.id,
        unitCode: level.unit_code,
        productLine: level.product_line || '',
        categoryId: category?.id || null,
        categoryName: category?.name || level.product_line || '未分类',
        title: level.title,
        knowledgePoint: level.knowledge_point || '',
        sort: Number(level.sort || 0),
        questionCount: Number(level.question_count || 0),
        status: level.status,
        questions: byLevel.get(level.id) || [],
      };
    }),
  };
}

function validateCsvFile(file) {
  if (!file) throw errors.badRequest('必须选择 CSV 文件', 'QUIZ_IMPORT_FILE_REQUIRED');
  if (!/\.csv$/i.test(String(file.fileName || ''))) {
    throw errors.badRequest('题库只支持 CSV；请把 Excel 另存为 CSV（UTF-8）后再上传', 'QUIZ_IMPORT_FILE_TYPE');
  }
  const mime = String(file.mimeType || '').toLowerCase().split(';', 1)[0].trim();
  if (mime && !['text/csv', 'application/vnd.ms-excel', 'text/plain', 'application/octet-stream'].includes(mime)) {
    throw errors.badRequest('文件类型不是 CSV', 'QUIZ_IMPORT_FILE_TYPE');
  }
  if (!file.buffer?.length) throw errors.badRequest('CSV 文件是空的', 'QUIZ_IMPORT_FILE_EMPTY');
  if (file.buffer.length > MAX_CSV_BYTES) throw errors.badRequest('CSV 不能超过 8MB', 'QUIZ_IMPORT_FILE_TOO_LARGE');
}

function previewOf(report) {
  return {
    valid: report.valid,
    errors: report.errors,
    warnings: report.warnings,
    levelCount: report.levels.length,
    questionCount: report.totalQuestions,
    levels: report.levels.map((level) => ({
      unitCode: level.unitCode,
      title: level.title,
      productLine: level.productLine,
      questionCount: level.questions.length,
    })),
  };
}

function normalizeQuestionInput(body) {
  const type = normalizeQuizType(body.type);
  if (!type) throw errors.badRequest('题型不合法', 'QUIZ_QUESTION_TYPE');
  const stem = String(body.stem || '').trim();
  if (!stem) throw errors.badRequest('题干不能为空', 'QUIZ_QUESTION_STEM');
  if (stem.length > 4000) throw errors.badRequest('题干超过 4000 字', 'QUIZ_QUESTION_STEM');
  const explanation = String(body.explanation || '').trim();
  const knowledgePoint = String(body.knowledgePoint || '').trim().slice(0, 255);
  const sourcePaper = String(body.sourcePaper || '').trim().slice(0, 255);

  let options;
  if (type === 'SINGLE' || type === 'MULTIPLE') {
    const source = Array.isArray(body.options) ? body.options : [];
    options = source.map((item, index) => ({
      key: String(item?.key || String.fromCharCode(65 + index)).trim().toUpperCase(),
      text: String(item?.text || '').trim(),
    })).filter((item) => item.text);
    if (options.length < 2) throw errors.badRequest('选择题至少要有 2 个非空选项', 'QUIZ_QUESTION_OPTIONS');
    if (options.length > 4) throw errors.badRequest('选择题最多 4 个选项', 'QUIZ_QUESTION_OPTIONS');
    if (!options.every((item) => ['A', 'B', 'C', 'D'].includes(item.key))) {
      throw errors.badRequest('选项字母只能是 A-D', 'QUIZ_QUESTION_OPTIONS');
    }
    if (new Set(options.map((item) => item.key)).size !== options.length) {
      throw errors.badRequest('选项字母重复', 'QUIZ_QUESTION_OPTIONS');
    }
  } else if (type === 'JUDGE') {
    options = judgeOptions();
  } else {
    options = [];
  }

  const answer = normalizeCorrectAnswer(type, body.answer);
  if (!answer) throw errors.badRequest('答案不合法', 'QUIZ_QUESTION_ANSWER');
  if (type === 'SINGLE') {
    if (!options.some((item) => item.key === answer.value)) throw errors.badRequest('答案不在选项里', 'QUIZ_QUESTION_ANSWER');
  } else if (type === 'MULTIPLE') {
    if (answer.values.length < 2) throw errors.badRequest('多选题至少要有 2 个正确选项', 'QUIZ_QUESTION_ANSWER');
    if (!answer.values.every((key) => options.some((item) => item.key === key))) {
      throw errors.badRequest('答案不在选项里', 'QUIZ_QUESTION_ANSWER');
    }
  } else if (type === 'JUDGE') {
    if (!['√', '×'].includes(answer.value)) throw errors.badRequest('判断题答案只能是 √ 或 ×', 'QUIZ_QUESTION_ANSWER');
  } else if (type === 'FILL') {
    if (!answer.accepted.length) throw errors.badRequest('填空题至少要有 1 个可接受答案', 'QUIZ_QUESTION_ANSWER');
  }
  return { type, stem, options, answer, explanation, knowledgePoint, sourcePaper };
}

async function recomputeLevelProgressForLevel(levelId, now) {
  await aq(
    `UPDATE quiz_level_progress SET
       total_count=(SELECT COUNT(*) FROM quiz_questions q WHERE q.level_id=? AND q.status='PUBLISHED'),
       answered_count=(SELECT COUNT(*) FROM quiz_question_progress p JOIN quiz_questions q ON q.id=p.question_id
         WHERE p.student_id=quiz_level_progress.student_id AND p.level_id=? AND q.status='PUBLISHED' AND p.last_answered_at IS NOT NULL),
       correct_count=(SELECT COUNT(*) FROM quiz_question_progress p JOIN quiz_questions q ON q.id=p.question_id
         WHERE p.student_id=quiz_level_progress.student_id AND p.level_id=? AND q.status='PUBLISHED' AND p.last_correct=1),
       updated_at=?
     WHERE level_id=?`,
    [levelId, levelId, levelId, now, levelId],
  );
  await aq(
    `UPDATE quiz_level_progress SET
       status=CASE WHEN total_count>0 AND answered_count>=total_count THEN 'COMPLETED' WHEN answered_count>0 THEN 'IN_PROGRESS' ELSE 'NOT_STARTED' END,
       completed_at=CASE WHEN total_count>0 AND answered_count>=total_count THEN COALESCE(completed_at, ?) ELSE NULL END,
       updated_at=?
     WHERE level_id=?`,
    [now, now, levelId],
  );
}

export async function handleQuizzes(ctx, part, method) {
  if (!part.startsWith('/quizzes')) return null;
  requireRole(ctx, ['SUPER_ADMIN']);

  if (part === '/quizzes' && method === 'GET') return await listPackages();

  if (part === '/quizzes/import' && method === 'POST') {
    const contentType = String(ctx.req?.headers?.['content-type'] || '');
    const multipart = parseMultipartFormData(ctx.rawBody || Buffer.alloc(0), contentType);
    const file = multipart.file;
    validateCsvFile(file);
    const packageId = String(multipart.fields.packageId || '').trim() || null;
    const title = String(multipart.fields.title || '').trim();
    const description = String(multipart.fields.description || '').trim();
    const dryRun = ctx.search.get('dryRun') === '1' || multipart.fields.dryRun === '1';
    const csvText = file.buffer.toString('utf8');
    const report = parseQuizCsv(csvText);
    if (dryRun) return { dryRun: true, ...previewOf(report) };
    if (!report.valid) {
      throw errors.badRequest('题库校验未通过，请按预览里的错误行修正后重试', 'QUIZ_IMPORT_INVALID', {
        errors: report.errors,
        warnings: report.warnings,
      });
    }
    const result = await importQuizCsv({
      packageId,
      title,
      description,
      csvText,
      actorId: ctx.auth?.user?.id || null,
    });
    await audit(ctx, 'QUIZ_IMPORT', 'QUIZ_PACKAGE', result.packageId, null, {
      levelCount: result.levelCount,
      questionCount: result.questionCount,
      archivedQuestionCount: result.archivedQuestionCount,
    });
    return { dryRun: false, ...result };
  }

    const questionMatch = part.match(/^\/quizzes\/questions\/([^/]+)$/);
  if (questionMatch && method === 'PUT') {
    const questionId = decode(questionMatch[1]);
    const question = await arow(
      `SELECT q.*, l.unit_code, l.package_id AS level_package_id, p.owner_type
       FROM quiz_questions q
       JOIN quiz_levels l ON l.id=q.level_id
       JOIN quiz_packages p ON p.id=q.package_id
       WHERE q.id=? AND p.owner_type='PLATFORM'`,
      [questionId],
    );
    if (!question) throw errors.notFound('题目不存在', 'QUIZ_QUESTION_NOT_FOUND');
    const before = serializeQuestion(question);
    const normalized = normalizeQuestionInput(ctx.body || {});
    const contentHash = createHash('sha1')
      .update(`${question.unit_code}|${normalized.type}|${normalizeStem(normalized.stem)}`)
      .digest('hex');
    const duplicate = await arow(
      'SELECT id FROM quiz_questions WHERE level_id=? AND content_hash=? AND id<>?',
      [question.level_id, contentHash, questionId],
    );
    if (duplicate) throw errors.conflict('同一课题里已有相同题干的题目', 'QUIZ_QUESTION_DUPLICATE');

    const oldAnswer = normalizeCorrectAnswer(question.type, parseJson(question.answer, {}));
    const oldKeys = (parseJson(question.options, []) || []).map((item) => item.key).sort().join(',');
    const newKeys = (normalized.options || []).map((item) => item.key).sort().join(',');
    const answerChanged = question.type !== normalized.type
      || json(oldAnswer) !== json(normalized.answer)
      || oldKeys !== newKeys;
    const now = nowIso();
    await atransaction(async () => {
      await aq(
        `UPDATE quiz_questions SET type=?, stem=?, options=?, answer=?, explanation=?, knowledge_point=?, source_paper=?, content_hash=?, updated_at=? WHERE id=?`,
        [normalized.type, normalized.stem, json(normalized.options), json(normalized.answer), normalized.explanation, normalized.knowledgePoint, normalized.sourcePaper, contentHash, now, questionId],
      );
      if (answerChanged) {
        // 判分口径变了：清掉该题进度，并重算这个课题下所有学生的级别进度。
        await aq('DELETE FROM quiz_question_progress WHERE question_id=?', [questionId]);
        await recomputeLevelProgressForLevel(question.level_id, now);
      }
    });
    const updated = await arow('SELECT * FROM quiz_questions WHERE id=?', [questionId]);
    await audit(ctx, 'QUIZ_QUESTION_UPDATE', 'QUIZ_QUESTION', questionId, before, serializeQuestion(updated));
    return { question: serializeQuestion(updated), progressReset: answerChanged };
  }

const categoryCreateMatch = part.match(/^\/quizzes\/([^/]+)\/categories$/);
  if (categoryCreateMatch && method === 'POST') {
    const packageId = decode(categoryCreateMatch[1]);
    await loadPackage(packageId);
    const name = String(ctx.body?.name || '').trim();
    if (!name) throw errors.badRequest('分类名不能为空', 'QUIZ_CATEGORY_NAME');
    if (name.length > 100) throw errors.badRequest('分类名不能超过 100 字', 'QUIZ_CATEGORY_NAME');
    const duplicate = await arow('SELECT id FROM quiz_categories WHERE package_id=? AND name=?', [packageId, name]);
    if (duplicate) throw errors.conflict('分类名已存在', 'QUIZ_CATEGORY_DUPLICATE');
    const maxRow = await arow('SELECT MAX(sort) AS max_sort FROM quiz_categories WHERE package_id=?', [packageId]);
    const now = nowIso();
    const categoryId = id('quiz_category');
    await aq(
      'INSERT INTO quiz_categories(id,package_id,name,sort,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      [categoryId, packageId, name, Number(maxRow?.max_sort || 0) + 1, now, now],
    );
    await audit(ctx, 'QUIZ_CATEGORY_CREATE', 'QUIZ_CATEGORY', categoryId, null, { packageId, name });
    return { category: { id: categoryId, packageId, name, sort: Number(maxRow?.max_sort || 0) + 1 } };
  }

  const categoryMatch = part.match(/^\/quizzes\/categories\/([^/]+)$/);
  if (categoryMatch && (method === 'PUT' || method === 'DELETE')) {
    const categoryId = decode(categoryMatch[1]);
    const category = await arow(
      `SELECT c.*, p.owner_type FROM quiz_categories c JOIN quiz_packages p ON p.id=c.package_id
       WHERE c.id=? AND p.owner_type='PLATFORM'`,
      [categoryId],
    );
    if (!category) throw errors.notFound('分类不存在', 'QUIZ_CATEGORY_NOT_FOUND');
    if (method === 'DELETE') {
      const used = await arow('SELECT COUNT(*) AS total FROM quiz_levels WHERE category_id=?', [categoryId]);
      if (Number(used?.total || 0) > 0) throw errors.conflict('这个分类下还有课题，先把课题移到别的分类', 'QUIZ_CATEGORY_NOT_EMPTY');
      await aq('DELETE FROM quiz_categories WHERE id=?', [categoryId]);
      await audit(ctx, 'QUIZ_CATEGORY_DELETE', 'QUIZ_CATEGORY', categoryId, category, null);
      return { deleted: true, id: categoryId };
    }
    const name = String(ctx.body?.name ?? category.name).trim();
    if (!name) throw errors.badRequest('分类名不能为空', 'QUIZ_CATEGORY_NAME');
    if (name.length > 100) throw errors.badRequest('分类名不能超过 100 字', 'QUIZ_CATEGORY_NAME');
    const sort = Number.isFinite(Number(ctx.body?.sort)) ? Math.max(0, Math.floor(Number(ctx.body.sort))) : Number(category.sort || 0);
    const duplicate = await arow('SELECT id FROM quiz_categories WHERE package_id=? AND name=? AND id<>?', [category.package_id, name, categoryId]);
    if (duplicate) throw errors.conflict('分类名已存在', 'QUIZ_CATEGORY_DUPLICATE');
    const now = nowIso();
    await atransaction(async () => {
      await aq('UPDATE quiz_categories SET name=?, sort=?, updated_at=? WHERE id=?', [name, sort, now, categoryId]);
      if (name !== category.name) {
        await aq('UPDATE quiz_levels SET product_line=?, updated_at=? WHERE category_id=?', [name, now, categoryId]);
      }
    });
    await audit(ctx, 'QUIZ_CATEGORY_UPDATE', 'QUIZ_CATEGORY', categoryId, category, { name, sort });
    return { category: { ...category, name, sort, updated_at: now } };
  }

  const levelMatch = part.match(/^\/quizzes\/levels\/([^/]+)$/);
  if (levelMatch && method === 'PUT') {
    const levelId = decode(levelMatch[1]);
    const level = await arow(
      `SELECT l.*, p.owner_type FROM quiz_levels l JOIN quiz_packages p ON p.id=l.package_id
       WHERE l.id=? AND p.owner_type='PLATFORM'`,
      [levelId],
    );
    if (!level) throw errors.notFound('课题不存在', 'QUIZ_LEVEL_NOT_FOUND');
    const categoryId = ctx.body?.categoryId ? decode(String(ctx.body.categoryId)) : null;
    let category = null;
    if (categoryId) {
      category = await arow('SELECT * FROM quiz_categories WHERE id=? AND package_id=?', [categoryId, level.package_id]);
      if (!category) throw errors.badRequest('分类不属于这个题库', 'QUIZ_CATEGORY_NOT_FOUND');
    }
    const productLine = category?.name || '未分类';
    await aq('UPDATE quiz_levels SET category_id=?, product_line=?, updated_at=? WHERE id=?', [category?.id || null, productLine, nowIso(), levelId]);
    await audit(ctx, 'QUIZ_LEVEL_CATEGORY_UPDATE', 'QUIZ_LEVEL', levelId, { categoryId: level.category_id, productLine: level.product_line }, { categoryId: category?.id || null, productLine });
    return { level: { ...level, category_id: category?.id || null, product_line: productLine } };
  }

const detailMatch = part.match(/^\/quizzes\/([^/]+)$/);
  if (detailMatch && method === 'GET') return await packageDetail(decode(detailMatch[1]));

  const statusMatch = part.match(/^\/quizzes\/([^/]+)\/(archive|publish)$/);
  if (statusMatch && method === 'POST') {
    const packageId = decode(statusMatch[1]);
    const pkg = await loadPackage(packageId);
    const status = statusMatch[2] === 'archive' ? 'ARCHIVED' : 'PUBLISHED';
    const now = nowIso();
    await aq('UPDATE quiz_packages SET status=?, updated_at=? WHERE id=?', [status, now, packageId]);
    await audit(ctx, statusMatch[2] === 'archive' ? 'QUIZ_ARCHIVE' : 'QUIZ_PUBLISH', 'QUIZ_PACKAGE', packageId, pkg, { status });
    return { package: serializePackage(await loadPackage(packageId)) };
  }

  return null;
}
