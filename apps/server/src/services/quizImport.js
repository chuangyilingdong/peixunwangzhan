// 题库 CSV 导入：解析、校验、按 (unit_code / content_hash) 幂等 upsert。
//
// 为什么是 CSV 不是 xlsx：仓库没有 xlsx 解析依赖，生产发布只安装 mysql2；
// 首版统一走「Excel 另存为 CSV（UTF-8）」，复用 ooxml/xlsx.js 里的 parseCsv。
//
// 导入语义：
//   · 按 单元 分组 → quiz_levels；按 题干哈希 → quiz_questions。
//   · 先整包把旧级别/旧题标记 ARCHIVED，再把本次出现的级别/题标回 PUBLISHED；
//     不硬删除，历史 attempts 的 question_snapshot 仍然可查。
//   · 题目的 type/answer/options 变了 → 清掉该题的 quiz_question_progress（旧“答对”不再算数）。
import { createHash } from 'node:crypto';
import { aq, arow, arows, atransaction } from '@platform/database';
import { errors, id, json, nowIso, parseJson } from '../lib.js';
import { parseCsv } from './ooxml/xlsx.js';
import { judgeOptions, normalizeCorrectAnswer, normalizeQuizType, normalizeStem } from './quizGrading.js';

const REQUIRED_HEADERS = ['单元', '课题', '题型', '题干', '答案'];
const CHOICE_KEYS = ['A', 'B', 'C', 'D'];
const MAX_ERRORS = 200;
const MAX_STEM_LENGTH = 4000;
const MAX_OPTION_LENGTH = 1000;
const MAX_LEVELS = 500;
const MAX_QUESTIONS = 5000;

function sha1(value) {
  return createHash('sha1').update(String(value)).digest('hex');
}

function headerIndex(header, name) {
  const index = header.findIndex((item) => String(item).trim() === name);
  return index >= 0 ? index : -1;
}

function cell(row, index) {
  return index >= 0 ? String(row[index] ?? '').trim() : '';
}

function unitSortKey(unitCode) {
  const match = /^([A-Za-z]+)(\d+)$/.exec(unitCode);
  if (!match) return [unitCode, 0];
  return [match[1].toUpperCase(), Number(match[2])];
}

function compareLevels(a, b) {
  const [prefixA, numberA] = unitSortKey(a.unitCode);
  const [prefixB, numberB] = unitSortKey(b.unitCode);
  if (prefixA !== prefixB) return prefixA.localeCompare(prefixB);
  return numberA - numberB;
}

function productLineOf(unitCode, explicit) {
  if (explicit) return explicit;
  if (/^C/i.test(unitCode)) return '创作';
  if (/^P/i.test(unitCode)) return '编程';
  return '';
}

function pushError(report, row, field, message) {
  if (report.errors.length >= MAX_ERRORS) return;
  report.errors.push({ row, field, message });
}

/**
 * 解析并校验 CSV。返回 { valid, levels, errors, warnings, totalQuestions }。
 * 不写库，dry-run 和正式导入共用这一份口径。
 */
export function parseQuizCsv(csvText) {
  const report = { valid: false, levels: [], errors: [], warnings: [], totalQuestions: 0 };
  const text = String(csvText ?? '').replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
  const table = parseCsv(text);
  if (table.length < 2) {
    report.errors.push({ row: 0, field: '', message: 'CSV 没有数据行' });
    return report;
  }
  const header = table[0].map((item) => String(item ?? '').trim());
  const indexOf = new Map();
  for (const name of [...REQUIRED_HEADERS, '知识点', '选项A', '选项B', '选项C', '选项D', '来源卷', '解析', '产品线']) {
    const index = headerIndex(header, name);
    if (index >= 0) indexOf.set(name, index);
  }
  for (const name of REQUIRED_HEADERS) {
    if (!indexOf.has(name)) report.errors.push({ row: 1, field: name, message: `缺少表头「${name}」` });
  }
  if (report.errors.length) return report;

  const levels = new Map();
  let rowNumber = 1;
  for (const row of table.slice(1)) {
    rowNumber += 1;
    const unitCode = cell(row, indexOf.get('单元'));
    const levelTitle = cell(row, indexOf.get('课题'));
    const rawType = cell(row, indexOf.get('题型'));
    const stem = cell(row, indexOf.get('题干'));
    const rawAnswer = cell(row, indexOf.get('答案'));
    const explanation = cell(row, indexOf.get('解析'));
    const knowledgePoint = cell(row, indexOf.get('知识点'));
    const sourcePaper = cell(row, indexOf.get('来源卷'));
    const explicitLine = cell(row, indexOf.get('产品线'));
    const type = normalizeQuizType(rawType);

    if (!unitCode) { pushError(report, rowNumber, '单元', '单元不能为空'); continue; }
    if (!levelTitle) { pushError(report, rowNumber, '课题', '课题不能为空'); continue; }
    if (!type) { pushError(report, rowNumber, '题型', `不认识的题型「${rawType}」`); continue; }
    if (!stem) { pushError(report, rowNumber, '题干', '题干不能为空'); continue; }
    if (stem.length > MAX_STEM_LENGTH) { pushError(report, rowNumber, '题干', `题干超过 ${MAX_STEM_LENGTH} 字`); continue; }
    if (!rawAnswer) { pushError(report, rowNumber, '答案', '答案不能为空'); continue; }
    if (!explanation) report.warnings.push({ row: rowNumber, field: '解析', message: '解析为空（学生答完看不到解析）' });

    let level = levels.get(unitCode);
    if (!level) {
      level = {
        unitCode,
        title: levelTitle,
        productLine: productLineOf(unitCode, explicitLine),
        knowledgePoint,
        sort: 0,
        questions: [],
        seenHashes: new Set(),
      };
      levels.set(unitCode, level);
    } else if (level.title !== levelTitle) {
      pushError(report, rowNumber, '课题', `同一单元「${unitCode}」的课题不一致：${level.title} / ${levelTitle}`);
      continue;
    }

    const options = [];
    if (type === 'SINGLE' || type === 'MULTIPLE') {
      for (const key of CHOICE_KEYS) {
        const textValue = cell(row, indexOf.get(`选项${key}`));
        if (!textValue) continue;
        if (textValue.length > MAX_OPTION_LENGTH) {
          pushError(report, rowNumber, `选项${key}`, `选项超过 ${MAX_OPTION_LENGTH} 字`);
        }
        options.push({ key, text: textValue });
      }
      if (options.length < 2) {
        pushError(report, rowNumber, '选项', '选择题至少要有 2 个非空选项');
        continue;
      }
    } else if (type === 'JUDGE') {
      options.push(...judgeOptions());
    }

    let answer;
    if (type === 'SINGLE') {
      const letters = rawAnswer.toUpperCase().replace(/[^A-Z]/g, '');
      if (letters.length !== 1) {
        pushError(report, rowNumber, '答案', '单选题答案必须是 1 个选项字母');
        continue;
      }
      if (!options.some((item) => item.key === letters)) {
        pushError(report, rowNumber, '答案', `答案「${letters}」不在选项里`);
        continue;
      }
      answer = { value: letters };
    } else if (type === 'MULTIPLE') {
      const letters = [...new Set(rawAnswer.toUpperCase().replace(/[^A-Z]/g, '').split(''))].sort();
      if (letters.length < 2) {
        pushError(report, rowNumber, '答案', '多选题答案至少要有 2 个选项字母');
        continue;
      }
      if (!letters.every((letter) => options.some((item) => item.key === letter))) {
        pushError(report, rowNumber, '答案', `答案「${letters.join('')}」里有选项以外的字母`);
        continue;
      }
      answer = { values: letters };
    } else if (type === 'JUDGE') {
      const normalized = normalizeCorrectAnswer('JUDGE', { value: rawAnswer });
      if (!normalized) {
        pushError(report, rowNumber, '答案', '判断题答案只能是 √ 或 ×');
        continue;
      }
      answer = normalized;
    } else {
      const accepted = rawAnswer.split(/[|｜]/).map((item) => item.trim()).filter(Boolean);
      if (!accepted.length) {
        pushError(report, rowNumber, '答案', '填空题至少要有 1 个可接受答案');
        continue;
      }
      answer = { accepted: [...new Set(accepted)] };
    }

    const contentHash = sha1(`${unitCode}|${type}|${normalizeStem(stem)}`);
    if (level.seenHashes.has(contentHash)) {
      pushError(report, rowNumber, '题干', '同一单元内出现重复题干');
      continue;
    }
    level.seenHashes.add(contentHash);
    level.questions.push({
      type,
      stem,
      options,
      answer,
      explanation,
      knowledgePoint,
      sourcePaper,
      sort: level.questions.length + 1,
      contentHash,
    });
  }

  if (!report.errors.length && !levels.size) report.errors.push({ row: 0, field: '', message: '没有解析出任何题目' });
  if (levels.size > MAX_LEVELS) report.errors.push({ row: 0, field: '单元', message: `单元超过 ${MAX_LEVELS} 个` });
  const totalQuestions = [...levels.values()].reduce((total, level) => total + level.questions.length, 0);
  if (totalQuestions > MAX_QUESTIONS) report.errors.push({ row: 0, field: '题干', message: `题目超过 ${MAX_QUESTIONS} 道` });

  const ordered = [...levels.values()]
    .map((level) => ({ ...level, seenHashes: undefined }))
    .sort(compareLevels)
    .map((level, index) => ({ ...level, sort: index + 1 }));
  report.levels = ordered;
  report.totalQuestions = totalQuestions;
  report.valid = report.errors.length === 0;
  return report;
}

function sameJson(a, b) {
  return json(a) === json(b);
}

/**
 * 正式导入。packageId 为空时按 title 新建；不为空时更新该课包。
 * 返回 { packageId, levelCount, questionCount, archivedQuestionCount }。
 */
export async function importQuizCsv({ packageId = null, title = '', description = '', csvText, actorId }) {
  const report = parseQuizCsv(csvText);
  if (!report.valid) {
    throw errors.badRequest('题库校验未通过', 'QUIZ_IMPORT_INVALID', {
      errors: report.errors,
      warnings: report.warnings,
    });
  }
  const now = nowIso();
  const packageTitle = String(title || '').trim() || 'AI答题题库';
  const result = await atransaction(async () => {
    let packageRow = null;
    if (packageId) {
      packageRow = await arow("SELECT * FROM quiz_packages WHERE id=? AND owner_type='PLATFORM'", [packageId]);
      if (!packageRow) throw errors.notFound('答题课包不存在', 'QUIZ_PACKAGE_NOT_FOUND');
    } else {
      const newId = id('quiz_package');
      await aq(
        `INSERT INTO quiz_packages(id,title,description,cover_image_url,owner_type,org_id,status,level_count,question_count,created_by,published_at,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [newId, packageTitle, String(description || ''), null, 'PLATFORM', null, 'PUBLISHED', 0, 0, actorId || null, now, now, now],
      );
      packageRow = await arow('SELECT * FROM quiz_packages WHERE id=?', [newId]);
    }
    const packageIdValue = packageRow.id;

    // 分类：CSV 里的「产品线」就是分类名；已有分类保留后台配置的 sort，新分类追加到末尾。
    const categoryNames = [];
    for (const level of report.levels) {
      const name = String(level.productLine || '未分类').trim() || '未分类';
      if (!categoryNames.includes(name)) categoryNames.push(name);
    }
    const categoryIds = new Map();
    const maxSortRow = await arow('SELECT MAX(sort) AS max_sort FROM quiz_categories WHERE package_id=?', [packageIdValue]);
    let nextCategorySort = Number(maxSortRow?.max_sort || 0) + 1;
    for (const name of categoryNames) {
      let category = await arow('SELECT * FROM quiz_categories WHERE package_id=? AND name=?', [packageIdValue, name]);
      if (!category) {
        const categoryId = id('quiz_category');
        await aq(
          'INSERT INTO quiz_categories(id,package_id,name,sort,created_at,updated_at) VALUES(?,?,?,?,?,?)',
          [categoryId, packageIdValue, name, nextCategorySort, now, now],
        );
        nextCategorySort += 1;
        category = { id: categoryId };
      }
      categoryIds.set(name, category.id);
    }

    const beforeQuestionRow = await arow('SELECT COUNT(*) AS total FROM quiz_questions WHERE package_id=?', [packageIdValue]);
    const beforeQuestionCount = Number(beforeQuestionRow?.total || 0);

    // 先整包归档，下面把本次出现的级别/题标回 PUBLISHED。
    await aq('UPDATE quiz_levels SET status=?, updated_at=? WHERE package_id=?', ['ARCHIVED', now, packageIdValue]);
    await aq('UPDATE quiz_questions SET status=?, updated_at=? WHERE package_id=?', ['ARCHIVED', now, packageIdValue]);

    let questionCount = 0;
    for (const level of report.levels) {
      const categoryName = String(level.productLine || '未分类').trim() || '未分类';
      const categoryId = categoryIds.get(categoryName) || null;
      let levelRow = await arow('SELECT * FROM quiz_levels WHERE package_id=? AND unit_code=?', [packageIdValue, level.unitCode]);
      if (levelRow) {
        await aq(
          `UPDATE quiz_levels SET product_line=?, category_id=?, title=?, knowledge_point=?, sort=?, status=?, updated_at=? WHERE id=?`,
          [categoryName, categoryId, level.title, level.knowledgePoint, level.sort, 'PUBLISHED', now, levelRow.id],
        );
      } else {
        const levelId = id('quiz_level');
        await aq(
          `INSERT INTO quiz_levels(id,package_id,unit_code,product_line,category_id,title,knowledge_point,sort,status,question_count,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          [levelId, packageIdValue, level.unitCode, categoryName, categoryId, level.title, level.knowledgePoint, level.sort, 'PUBLISHED', 0, now, now],
        );
        levelRow = await arow('SELECT * FROM quiz_levels WHERE id=?', [levelId]);
      }

      let levelQuestionCount = 0;
      for (const question of level.questions) {
        const existing = await arow('SELECT * FROM quiz_questions WHERE level_id=? AND content_hash=?', [levelRow.id, question.contentHash]);
        if (existing) {
          const answerChanged = !sameJson(parseJson(existing.answer, null), question.answer)
            || existing.type !== question.type
            || !sameJson(parseJson(existing.options, []), question.options);
          await aq(
            `UPDATE quiz_questions SET type=?, stem=?, options=?, answer=?, explanation=?, knowledge_point=?, source_paper=?, score=?, sort=?, status=?, updated_at=? WHERE id=?`,
            [question.type, question.stem, json(question.options), json(question.answer), question.explanation, question.knowledgePoint, question.sourcePaper, 1, question.sort, 'PUBLISHED', now, existing.id],
          );
          if (answerChanged) {
            // 题目的判分口径变了：旧的“最近一次答对”不再可信，清掉该题进度（attempt 历史保留快照）。
            await aq('DELETE FROM quiz_question_progress WHERE question_id=?', [existing.id]);
          }
        } else {
          await aq(
            `INSERT INTO quiz_questions(id,package_id,level_id,type,stem,options,answer,explanation,knowledge_point,source_paper,score,sort,status,content_hash,created_at,updated_at)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [id('quiz_question'), packageIdValue, levelRow.id, question.type, question.stem, json(question.options), json(question.answer), question.explanation, question.knowledgePoint, question.sourcePaper, 1, question.sort, 'PUBLISHED', question.contentHash, now, now],
          );
        }
        levelQuestionCount += 1;
        questionCount += 1;
      }
      await aq('UPDATE quiz_levels SET question_count=?, status=?, updated_at=? WHERE id=?', [levelQuestionCount, levelQuestionCount > 0 ? 'PUBLISHED' : 'ARCHIVED', now, levelRow.id]);
    }

    const levelCountRow = await arow(`SELECT COUNT(*) AS total FROM quiz_levels WHERE package_id=? AND status='PUBLISHED'`, [packageIdValue]);
    const questionCountRow = await arow(`SELECT COUNT(*) AS total FROM quiz_questions WHERE package_id=? AND status='PUBLISHED'`, [packageIdValue]);
    const levelCount = Number(levelCountRow?.total || 0);
    const publishedQuestionCount = Number(questionCountRow?.total || 0);
    await aq(
      'UPDATE quiz_packages SET title=?, description=?, level_count=?, question_count=?, status=?, published_at=COALESCE(published_at, ?), updated_at=? WHERE id=?',
      [packageId ? (packageRow.title || packageTitle) : packageTitle, description || packageRow.description || '', levelCount, publishedQuestionCount, 'PUBLISHED', now, now, packageIdValue],
    );

    // 题目/级别增删后，重算已有学生的级别进度（总数与已答/答对数都以当前 PUBLISHED 题为准）。
    const progressRows = await arows('SELECT * FROM quiz_level_progress WHERE package_id=?', [packageIdValue]);
    for (const progress of progressRows) {
      const totals = await arow(
        `SELECT
           (SELECT COUNT(*) FROM quiz_questions q WHERE q.level_id=? AND q.status='PUBLISHED') AS total,
           (SELECT COUNT(*) FROM quiz_question_progress p JOIN quiz_questions q ON q.id=p.question_id
              WHERE p.student_id=? AND p.level_id=? AND q.status='PUBLISHED' AND p.last_answered_at IS NOT NULL) AS answered,
           (SELECT COUNT(*) FROM quiz_question_progress p JOIN quiz_questions q ON q.id=p.question_id
              WHERE p.student_id=? AND p.level_id=? AND q.status='PUBLISHED' AND p.last_correct=1) AS correct`,
        [progress.level_id, progress.student_id, progress.level_id, progress.student_id, progress.level_id],
      );
      const total = Number(totals?.total || 0);
      const answered = Number(totals?.answered || 0);
      const correct = Number(totals?.correct || 0);
      const status = total > 0 && answered >= total ? 'COMPLETED' : answered > 0 ? 'IN_PROGRESS' : 'NOT_STARTED';
      await aq(
        'UPDATE quiz_level_progress SET total_count=?, answered_count=?, correct_count=?, status=?, completed_at=CASE WHEN ?=? THEN COALESCE(completed_at, ?) ELSE NULL END, updated_at=? WHERE id=?',
        [total, answered, correct, status, status, 'COMPLETED', now, now, progress.id],
      );
    }

    return {
      packageId: packageIdValue,
      levelCount,
      questionCount: publishedQuestionCount,
      archivedQuestionCount: Math.max(0, beforeQuestionCount - publishedQuestionCount),
    };
  });

  return { ...result, warnings: report.warnings };
}
