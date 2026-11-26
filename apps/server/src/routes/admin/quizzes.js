// 平台管理端「AI答题」：题库列表/详情、CSV 导入（dry-run + 正式）、上下架。
//
// 权限：ADMIN_COURSES（与课包/课程编排同一个业务域，见 lib.js 的路径权限表）。
// 导入用 multipart CSV：不引入 xlsx 解析依赖，Excel 另存为 CSV 即可。
import { aq, arow, arows } from '@platform/database';
import { audit, errors, nowIso, parseJson, requireRole } from '../../lib.js';
import { parseMultipartFormData } from '../../services/fileUploadSecurity.js';
import { answerDisplay, normalizeCorrectAnswer, normalizeQuizType } from '../../services/quizGrading.js';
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
  const questions = await arows('SELECT * FROM quiz_questions WHERE package_id=? ORDER BY level_id, sort, id', [packageId]);
  const byLevel = new Map();
  for (const question of questions) {
    if (!byLevel.has(question.level_id)) byLevel.set(question.level_id, []);
    byLevel.get(question.level_id).push(serializeQuestion(question));
  }
  return {
    package: serializePackage(pkg),
    levels: levels.map((level) => ({
      id: level.id,
      unitCode: level.unit_code,
      productLine: level.product_line || '',
      title: level.title,
      knowledgePoint: level.knowledge_point || '',
      sort: Number(level.sort || 0),
      questionCount: Number(level.question_count || 0),
      status: level.status,
      questions: byLevel.get(level.id) || [],
    })),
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
