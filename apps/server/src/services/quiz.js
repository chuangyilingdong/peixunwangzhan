// 学生「AI答题」业务逻辑：课包/级别进度、attempt、逐题判分、错题本。
//
// ⚠️ 与课程域的边界：这里**不读** class_sessions / session_students / student_lesson_progress，
//    也不调用 resolveStudentLessonContext。答题是随时可做的自练习，不受课堂门禁影响。
import { aq, arow, arows, atransaction, isUniqueViolation } from '@platform/database';
import { errors, id, json, nowIso, parseJson } from '../lib.js';
import {
  answerDisplay,
  gradeAnswer,
  isStudentAnswerEmpty,
  normalizeCorrectAnswer,
  normalizeStudentAnswer,
  publicQuestion,
} from './quizGrading.js';

function identity(user) {
  return { studentId: String(user?.id || ''), orgId: String(user?.orgId || '') };
}

function parseQuestion(row) {
  return {
    ...row,
    options: parseJson(row.options, []),
    answer: parseJson(row.answer, {}),
    knowledgePoint: row.knowledge_point || '',
    sourcePaper: row.source_paper || '',
  };
}

function packageVisibleSql() {
  return `(owner_type='PLATFORM' OR org_id=?)`;
}

function serializePackage(row) {
  return {
    id: row.id,
    title: row.title,
    description: row.description || '',
    coverImageUrl: row.cover_image_url || null,
    levelCount: Number(row.level_count || 0),
    questionCount: Number(row.question_count || 0),
    status: row.status,
    publishedAt: row.published_at || null,
  };
}

function serializeAttempt(row) {
  return {
    id: row.id,
    packageId: row.package_id,
    levelId: row.level_id || null,
    mode: row.mode,
    status: row.status,
    totalCount: Number(row.total_count || 0),
    answeredCount: Number(row.answered_count || 0),
    correctCount: Number(row.correct_count || 0),
    startedAt: row.started_at,
    lastActivityAt: row.last_activity_at,
    completedAt: row.completed_at || null,
  };
}

function accuracyOf(correct, answered) {
  return answered > 0 ? Math.round((correct / answered) * 100) : 0;
}

function percentOf(answered, total) {
  return total > 0 ? Math.round((answered / total) * 100) : 0;
}

export function quizProgressStatus(answered, total) {
  if (total > 0 && answered >= total) return 'COMPLETED';
  return answered > 0 ? 'IN_PROGRESS' : 'NOT_STARTED';
}

async function packageProgress(user, packageId) {
  const { studentId, orgId } = identity(user);
  const row = await arow(
    `SELECT
       (SELECT COUNT(*) FROM quiz_questions q WHERE q.package_id=? AND q.status='PUBLISHED') AS total,
       (SELECT COUNT(*) FROM quiz_question_progress p JOIN quiz_questions q ON q.id=p.question_id
          WHERE p.student_id=? AND p.package_id=? AND q.status='PUBLISHED' AND p.last_answered_at IS NOT NULL) AS answered,
       (SELECT COUNT(*) FROM quiz_question_progress p JOIN quiz_questions q ON q.id=p.question_id
          WHERE p.student_id=? AND p.package_id=? AND q.status='PUBLISHED' AND p.last_correct=1) AS correct,
       (SELECT COUNT(*) FROM quiz_question_progress p JOIN quiz_questions q ON q.id=p.question_id
          WHERE p.student_id=? AND p.package_id=? AND q.status='PUBLISHED' AND p.last_correct=0) AS wrong`,
    [packageId, studentId, packageId, studentId, packageId, studentId, packageId],
  );
  const total = Number(row?.total || 0);
  const answered = Number(row?.answered || 0);
  const correct = Number(row?.correct || 0);
  const wrong = Number(row?.wrong || 0);
  const attempt = await arow(
    `SELECT id FROM quiz_attempts WHERE student_id=? AND org_id=? AND package_id=? AND status='IN_PROGRESS'
     ORDER BY updated_at DESC LIMIT 1`,
    [studentId, orgId, packageId],
  );
  return {
    total,
    answered,
    correct,
    wrong,
    accuracy: accuracyOf(correct, answered),
    percent: percentOf(answered, total),
    status: quizProgressStatus(answered, total),
    lastAttemptId: attempt?.id || null,
  };
}

export async function listQuizOverview(user) {
  const { orgId } = identity(user);
  const packages = await arows(
    `SELECT * FROM quiz_packages WHERE status='PUBLISHED' AND ${packageVisibleSql()} ORDER BY created_at DESC, title`,
    [orgId],
  );
  const items = [];
  for (const row of packages) {
    const progress = await packageProgress(user, row.id);
    items.push({ ...serializePackage(row), progress });
  }
  const summary = items.reduce((acc, item) => ({
    packageCount: acc.packageCount + 1,
    levelCount: acc.levelCount + item.levelCount,
    questionCount: acc.questionCount + item.progress.total,
    answeredCount: acc.answeredCount + item.progress.answered,
    correctCount: acc.correctCount + item.progress.correct,
    wrongCount: acc.wrongCount + item.progress.wrong,
  }), { packageCount: 0, levelCount: 0, questionCount: 0, answeredCount: 0, correctCount: 0, wrongCount: 0 });
  summary.accuracy = accuracyOf(summary.correctCount, summary.answeredCount);
  return { packages: items, summary };
}

export async function getQuizPackage(user, packageId) {
  const { studentId, orgId } = identity(user);
  const pkg = await arow(
    `SELECT * FROM quiz_packages WHERE id=? AND status='PUBLISHED' AND ${packageVisibleSql()}`,
    [packageId, orgId],
  );
  if (!pkg) throw errors.notFound('答题课包不存在或已下架', 'QUIZ_PACKAGE_NOT_FOUND');

  const levels = await arows(
    `SELECT * FROM quiz_levels WHERE package_id=? AND status='PUBLISHED' ORDER BY sort, unit_code`,
    [packageId],
  );
  const categoryRows = await arows(
    'SELECT * FROM quiz_categories WHERE package_id=? ORDER BY sort, name',
    [packageId],
  );
  const categoryById = new Map(categoryRows.map((item) => [item.id, item]));
  const categoryByName = new Map(categoryRows.map((item) => [item.name, item]));
  const progressRows = await arows(
    'SELECT * FROM quiz_level_progress WHERE student_id=? AND org_id=? AND package_id=?',
    [studentId, orgId, packageId],
  );
  const progressByLevel = new Map(progressRows.map((item) => [item.level_id, item]));
  const attemptRows = await arows(
    `SELECT id, level_id, status, updated_at FROM quiz_attempts
     WHERE student_id=? AND org_id=? AND package_id=? ORDER BY updated_at DESC`,
    [studentId, orgId, packageId],
  );
  const lastAttemptByLevel = new Map();
  for (const attempt of attemptRows) {
    if (attempt.level_id && !lastAttemptByLevel.has(attempt.level_id)) lastAttemptByLevel.set(attempt.level_id, attempt);
  }

  const items = levels.map((level) => {
    const progress = progressByLevel.get(level.id);
    const total = Number(level.question_count || 0);
    const answered = Number(progress?.answered_count || 0);
    const correct = Number(progress?.correct_count || 0);
    const lastAttempt = lastAttemptByLevel.get(level.id) || null;
    const category = categoryById.get(level.category_id) || categoryByName.get(level.product_line) || null;
    const categoryName = category?.name || level.product_line || '未分类';
    return {
      id: level.id,
      unitCode: level.unit_code,
      productLine: level.product_line || '',
      categoryId: category?.id || null,
      categoryName,
      title: level.title,
      knowledgePoint: level.knowledge_point || '',
      sort: Number(level.sort || 0),
      questionCount: total,
      progress: {
        total,
        answered,
        correct,
        accuracy: accuracyOf(correct, answered),
        percent: percentOf(answered, total),
        status: quizProgressStatus(answered, total),
        lastAttemptId: lastAttempt?.id || null,
        lastAttemptStatus: lastAttempt?.status || null,
        lastQuestionId: progress?.last_question_id || null,
      },
    };
  });
  // 分类计数：后台删/改分类后，只展示还有已发布课题的分类；未归类的课题单独成组。
  const categoryCounts = new Map();
  for (const item of items) {
    const key = item.categoryId || `name:${item.categoryName}`;
    if (!categoryCounts.has(key)) {
      const row = item.categoryId ? categoryById.get(item.categoryId) : null;
      categoryCounts.set(key, { id: row?.id || null, name: row?.name || item.categoryName, sort: Number(row?.sort || 999), levelCount: 0 });
    }
    categoryCounts.get(key).levelCount += 1;
  }
  const categories = [...categoryCounts.values()]
    .filter((item) => item.levelCount > 0)
    .sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name));
  const summary = await packageProgress(user, packageId);
  return { package: serializePackage(pkg), categories, levels: items, progress: summary };
}

async function loadLevelForStudent(user, levelId) {
  const { orgId } = identity(user);
  const level = await arow(
    `SELECT level.*, pkg.status AS package_status, pkg.owner_type, pkg.org_id
     FROM quiz_levels level JOIN quiz_packages pkg ON pkg.id=level.package_id
     WHERE level.id=? AND level.status='PUBLISHED'`,
    [levelId],
  );
  if (!level) throw errors.notFound('答题课题不存在', 'QUIZ_LEVEL_NOT_FOUND');
  if (level.package_status !== 'PUBLISHED' || !(level.owner_type === 'PLATFORM' || level.org_id === orgId)) {
    throw errors.notFound('答题课包不存在或已下架', 'QUIZ_PACKAGE_NOT_FOUND');
  }
  return level;
}

export async function startLevelAttempt(user, levelId, { restart = false } = {}) {
  const { studentId, orgId } = identity(user);
  const level = await loadLevelForStudent(user, levelId);
  const questions = await arows(
    `SELECT id FROM quiz_questions WHERE level_id=? AND status='PUBLISHED' ORDER BY sort, id`,
    [levelId],
  );
  if (!questions.length) throw errors.conflict('这个课题还没有题目', 'QUIZ_LEVEL_EMPTY');

  if (!restart) {
    const existing = await arow(
      `SELECT id FROM quiz_attempts WHERE student_id=? AND org_id=? AND level_id=? AND status='IN_PROGRESS'
       ORDER BY updated_at DESC LIMIT 1`,
      [studentId, orgId, levelId],
    );
    if (existing) return { attemptId: existing.id, resumed: true };
  } else {
    await aq(
      `UPDATE quiz_attempts SET status='ABANDONED', updated_at=? WHERE student_id=? AND org_id=? AND level_id=? AND status='IN_PROGRESS'`,
      [nowIso(), studentId, orgId, levelId],
    );
  }

  const now = nowIso();
  const attemptId = id('quiz_attempt');
  const questionIds = questions.map((item) => item.id);
  await atransaction(async () => {
    await aq(
      `INSERT INTO quiz_attempts(id,package_id,level_id,student_id,org_id,mode,status,question_ids,total_count,answered_count,correct_count,started_at,last_activity_at,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [attemptId, level.package_id, level.id, studentId, orgId, 'SEQUENTIAL', 'IN_PROGRESS', json(questionIds), questionIds.length, 0, 0, now, now, now, now],
    );
    const progress = await arow('SELECT * FROM quiz_level_progress WHERE student_id=? AND level_id=?', [studentId, levelId]);
    if (progress) {
      await aq('UPDATE quiz_level_progress SET last_attempt_id=?, total_count=?, updated_at=? WHERE id=?', [attemptId, questionIds.length, now, progress.id]);
    } else {
      await aq(
        `INSERT INTO quiz_level_progress(id,student_id,org_id,package_id,level_id,answered_count,correct_count,total_count,last_attempt_id,status,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        [id('quiz_level_progress'), studentId, orgId, level.package_id, levelId, 0, 0, questionIds.length, attemptId, 'NOT_STARTED', now],
      );
    }
  });
  return { attemptId, resumed: false };
}

export async function startWrongAttempt(user, packageId) {
  const { studentId, orgId } = identity(user);
  const pkg = await arow(
    `SELECT * FROM quiz_packages WHERE id=? AND status='PUBLISHED' AND ${packageVisibleSql()}`,
    [packageId, orgId],
  );
  if (!pkg) throw errors.notFound('答题课包不存在或已下架', 'QUIZ_PACKAGE_NOT_FOUND');

  const existing = await arow(
    `SELECT id FROM quiz_attempts WHERE student_id=? AND org_id=? AND package_id=? AND mode='WRONG' AND status='IN_PROGRESS'
     ORDER BY updated_at DESC LIMIT 1`,
    [studentId, orgId, packageId],
  );
  if (existing) return { attemptId: existing.id, resumed: true };

  const wrong = await arows(
    `SELECT p.question_id
     FROM quiz_question_progress p
     JOIN quiz_questions q ON q.id=p.question_id AND q.status='PUBLISHED'
     JOIN quiz_levels l ON l.id=p.level_id AND l.status='PUBLISHED'
     WHERE p.student_id=? AND p.org_id=? AND p.package_id=? AND p.last_correct=0
     ORDER BY l.sort, q.sort`,
    [studentId, orgId, packageId],
  );
  const questionIds = wrong.map((item) => item.question_id);
  if (!questionIds.length) throw errors.conflict('错题本是空的', 'QUIZ_NO_WRONG_QUESTIONS');

  const now = nowIso();
  const attemptId = id('quiz_attempt');
  await aq(
    `INSERT INTO quiz_attempts(id,package_id,level_id,student_id,org_id,mode,status,question_ids,total_count,answered_count,correct_count,started_at,last_activity_at,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [attemptId, packageId, null, studentId, orgId, 'WRONG', 'IN_PROGRESS', json(questionIds), questionIds.length, 0, 0, now, now, now, now],
  );
  return { attemptId, resumed: false };
}

async function loadAttempt(user, attemptId) {
  const { studentId, orgId } = identity(user);
  const attempt = await arow(
    'SELECT * FROM quiz_attempts WHERE id=? AND student_id=? AND org_id=?',
    [attemptId, studentId, orgId],
  );
  if (!attempt) throw errors.notFound('答题记录不存在', 'QUIZ_ATTEMPT_NOT_FOUND');
  return attempt;
}

function answerRowResult(row, question) {
  const selectedAnswer = parseJson(row.answer, {});
  const snapshot = parseJson(row.question_snapshot, null) || question;
  const parsed = parseQuestion(snapshot);
  return {
    questionId: row.question_id,
    isCorrect: Boolean(row.is_correct),
    selectedAnswer,
    selectedAnswerDisplay: answerDisplay(parsed.type, normalizeStudentAnswer(parsed.type, selectedAnswer), parsed.options),
    correctAnswer: normalizeCorrectAnswer(parsed.type, parsed.answer),
    correctAnswerDisplay: answerDisplay(parsed.type, normalizeCorrectAnswer(parsed.type, parsed.answer), parsed.options),
    explanation: parsed.explanation || '',
  };
}

export async function getAttempt(user, attemptId) {
  const attempt = await loadAttempt(user, attemptId);
  const levelRow = attempt.level_id
    ? await arow('SELECT unit_code, title FROM quiz_levels WHERE id=?', [attempt.level_id])
    : null;
  const pkgRow = await arow('SELECT title FROM quiz_packages WHERE id=?', [attempt.package_id]);
  const attemptPayload = {
    ...serializeAttempt(attempt),
    packageTitle: pkgRow?.title || '',
    unitCode: levelRow?.unit_code || '',
    levelTitle: levelRow?.title || (attempt.mode === 'WRONG' ? '错题重做' : ''),
  };
  const questionIds = parseJson(attempt.question_ids, []);
  const rows = questionIds.length
    ? await arows(`SELECT * FROM quiz_questions WHERE id IN (${questionIds.map(() => '?').join(',')})`, questionIds)
    : [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const answerRows = await arows('SELECT * FROM quiz_attempt_answers WHERE attempt_id=?', [attemptId]);
  const answers = new Map(answerRows.map((row) => [row.question_id, row]));

  const questions = [];
  for (const questionId of questionIds) {
    const row = byId.get(questionId);
    if (!row) continue;
    const live = parseQuestion(row);
    const answer = answers.get(questionId);
    if (answer) {
      const snapshot = parseJson(answer.question_snapshot, null);
      const parsedSnapshot = snapshot ? parseQuestion(snapshot) : live;
      const result = answerRowResult(answer, parsedSnapshot);
      questions.push({
        ...publicQuestion(parsedSnapshot, { includeAnswer: true }),
        ...result,
        answered: true,
        correctAnswer: result.correctAnswer,
        explanation: result.explanation,
      });
    } else {
      questions.push({ ...publicQuestion(live), answered: false });
    }
  }
  const current = questions.find((item) => !item.answered) || questions[questions.length - 1] || null;
  return { attempt: attemptPayload, questions, currentQuestionId: current?.id || null };
}

function validateAnswerForQuestion(question, studentAnswer) {
  if (question.type === 'SINGLE' || question.type === 'JUDGE') {
    if (!(question.options || []).some((item) => item.key === studentAnswer.value)) {
      throw errors.badRequest('答案不在选项里', 'QUIZ_ANSWER_INVALID');
    }
    return;
  }
  if (question.type === 'MULTIPLE') {
    const keys = new Set((question.options || []).map((item) => item.key));
    if (!studentAnswer.values.length || !studentAnswer.values.every((key) => keys.has(key))) {
      throw errors.badRequest('多选答案不在选项里', 'QUIZ_ANSWER_INVALID');
    }
  }
}

async function recomputeLevelProgress(studentId, orgId, packageId, levelId, attemptId, questionId, now) {
  const totals = await arow(
    `SELECT
       (SELECT COUNT(*) FROM quiz_questions q WHERE q.level_id=? AND q.status='PUBLISHED') AS total,
       (SELECT COUNT(*) FROM quiz_question_progress p JOIN quiz_questions q ON q.id=p.question_id
          WHERE p.student_id=? AND p.level_id=? AND q.status='PUBLISHED' AND p.last_answered_at IS NOT NULL) AS answered,
       (SELECT COUNT(*) FROM quiz_question_progress p JOIN quiz_questions q ON q.id=p.question_id
          WHERE p.student_id=? AND p.level_id=? AND q.status='PUBLISHED' AND p.last_correct=1) AS correct`,
    [levelId, studentId, levelId, studentId, levelId],
  );
  const total = Number(totals?.total || 0);
  const answered = Number(totals?.answered || 0);
  const correct = Number(totals?.correct || 0);
  const status = quizProgressStatus(answered, total);
  const existing = await arow('SELECT * FROM quiz_level_progress WHERE student_id=? AND level_id=?', [studentId, levelId]);
  if (existing) {
    await aq(
      'UPDATE quiz_level_progress SET answered_count=?, correct_count=?, total_count=?, last_attempt_id=?, last_question_id=?, status=?, completed_at=?, updated_at=? WHERE id=?',
      [answered, correct, total, attemptId, questionId, status, status === 'COMPLETED' ? (existing.completed_at || now) : null, now, existing.id],
    );
  } else {
    await aq(
      `INSERT INTO quiz_level_progress(id,student_id,org_id,package_id,level_id,answered_count,correct_count,total_count,last_attempt_id,last_question_id,status,completed_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id('quiz_level_progress'), studentId, orgId, packageId, levelId, answered, correct, total, attemptId, questionId, status, status === 'COMPLETED' ? now : null, now],
    );
  }
  return { answered, correct, total, status };
}

export async function submitAttemptAnswer(user, attemptId, questionId, rawAnswer) {
  const { studentId, orgId } = identity(user);
  const now = nowIso();
  try {
    return await atransaction(async () => {
      const attempt = await loadAttempt(user, attemptId);
      const questionIds = parseJson(attempt.question_ids, []);
      if (!questionIds.includes(questionId)) throw errors.badRequest('这道题不在本次练习里', 'QUIZ_QUESTION_NOT_IN_ATTEMPT');

      const existing = await arow('SELECT * FROM quiz_attempt_answers WHERE attempt_id=? AND question_id=?', [attemptId, questionId]);
      if (existing) {
        const question = await arow('SELECT * FROM quiz_questions WHERE id=?', [questionId]);
        const result = answerRowResult(existing, parseQuestion(question || {}));
        return { ...result, attempt: serializeAttempt(attempt), completed: attempt.status === 'COMPLETED' };
      }
      if (attempt.status !== 'IN_PROGRESS') throw errors.conflict('本次练习已经结束', 'QUIZ_ATTEMPT_COMPLETED');

      const questionRow = await arow('SELECT * FROM quiz_questions WHERE id=?', [questionId]);
      if (!questionRow) throw errors.notFound('题目不存在', 'QUIZ_QUESTION_NOT_FOUND');
      const question = parseQuestion(questionRow);
      const correctAnswer = normalizeCorrectAnswer(question.type, question.answer);
      if (!correctAnswer) throw errors.conflict('题目答案配置有误', 'QUIZ_QUESTION_INVALID');
      question.answer = correctAnswer;

      const studentAnswer = normalizeStudentAnswer(question.type, rawAnswer);
      if (isStudentAnswerEmpty(question.type, studentAnswer)) throw errors.badRequest('还没有选择答案', 'QUIZ_ANSWER_EMPTY');
      validateAnswerForQuestion(question, studentAnswer);
      const isCorrect = gradeAnswer(question, studentAnswer);
      const snapshot = {
        id: question.id,
        type: question.type,
        stem: question.stem,
        options: question.options,
        answer: question.answer,
        explanation: question.explanation || '',
        knowledgePoint: question.knowledgePoint || '',
        sourcePaper: question.sourcePaper || '',
        score: Number(question.score || 1),
      };

      await aq(
        `INSERT INTO quiz_attempt_answers(id,attempt_id,question_id,answer,is_correct,score,question_snapshot,answered_at)
         VALUES(?,?,?,?,?,?,?,?)`,
        [id('quiz_answer'), attemptId, questionId, json(studentAnswer), isCorrect ? 1 : 0, isCorrect ? snapshot.score : 0, json(snapshot), now],
      );

      const countRow = await arow(
        'SELECT COUNT(*) AS answered, COALESCE(SUM(is_correct),0) AS correct FROM quiz_attempt_answers WHERE attempt_id=?',
        [attemptId],
      );
      const answeredCount = Number(countRow?.answered || 0);
      const correctCount = Number(countRow?.correct || 0);
      const completed = answeredCount >= Number(attempt.total_count || 0);
      await aq(
        'UPDATE quiz_attempts SET answered_count=?, correct_count=?, status=?, completed_at=?, last_activity_at=?, updated_at=? WHERE id=?',
        [answeredCount, correctCount, completed ? 'COMPLETED' : 'IN_PROGRESS', completed ? now : null, now, now, attemptId],
      );

      const progress = await arow('SELECT * FROM quiz_question_progress WHERE student_id=? AND question_id=?', [studentId, questionId]);
      if (progress) {
        await aq(
          `UPDATE quiz_question_progress SET last_answer=?, last_correct=?, answered_count=answered_count+1, correct_count=correct_count+?, wrong_count=wrong_count+?, last_answered_at=?, mastered_at=COALESCE(mastered_at, ?), updated_at=? WHERE id=?`,
          [json(studentAnswer), isCorrect ? 1 : 0, isCorrect ? 1 : 0, isCorrect ? 0 : 1, now, isCorrect ? now : null, now, progress.id],
        );
      } else {
        await aq(
          `INSERT INTO quiz_question_progress(id,student_id,org_id,package_id,level_id,question_id,last_answer,last_correct,answered_count,correct_count,wrong_count,last_answered_at,mastered_at,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [id('quiz_question_progress'), studentId, orgId, attempt.package_id, questionRow.level_id, questionId, json(studentAnswer), isCorrect ? 1 : 0, 1, isCorrect ? 1 : 0, isCorrect ? 0 : 1, now, isCorrect ? now : null, now],
        );
      }

      const levelProgress = await recomputeLevelProgress(studentId, orgId, attempt.package_id, questionRow.level_id, attemptId, questionId, now);
      const updated = await arow('SELECT * FROM quiz_attempts WHERE id=?', [attemptId]);
      return {
        questionId,
        isCorrect,
        selectedAnswer: studentAnswer,
        selectedAnswerDisplay: answerDisplay(question.type, studentAnswer, question.options),
        correctAnswer: question.answer,
        correctAnswerDisplay: answerDisplay(question.type, question.answer, question.options),
        explanation: question.explanation || '',
        attempt: serializeAttempt(updated),
        levelProgress,
        completed,
      };
    });
  } catch (error) {
    // 并发重复提交：唯一索引兜底，返回已经落库的那一条。
    if (!isUniqueViolation(error)) throw error;
    const existing = await arow('SELECT * FROM quiz_attempt_answers WHERE attempt_id=? AND question_id=?', [attemptId, questionId]);
    const question = await arow('SELECT * FROM quiz_questions WHERE id=?', [questionId]);
    if (!existing) throw error;
    const result = answerRowResult(existing, parseQuestion(question || {}));
    const attempt = await loadAttempt(user, attemptId);
    return { ...result, attempt: serializeAttempt(attempt), completed: attempt.status === 'COMPLETED' };
  }
}

export async function getAttemptResult(user, attemptId) {
  const attempt = await loadAttempt(user, attemptId);
  const levelRow = attempt.level_id
    ? await arow('SELECT unit_code, title FROM quiz_levels WHERE id=?', [attempt.level_id])
    : null;
  const pkgRow = await arow('SELECT title FROM quiz_packages WHERE id=?', [attempt.package_id]);
  const attemptPayload = {
    ...serializeAttempt(attempt),
    packageTitle: pkgRow?.title || '',
    unitCode: levelRow?.unit_code || '',
    levelTitle: levelRow?.title || (attempt.mode === 'WRONG' ? '错题重做' : ''),
  };
  const answerRows = await arows('SELECT * FROM quiz_attempt_answers WHERE attempt_id=? ORDER BY answered_at', [attemptId]);
  const questionIds = parseJson(attempt.question_ids, []);
  const rows = questionIds.length
    ? await arows(`SELECT * FROM quiz_questions WHERE id IN (${questionIds.map(() => '?').join(',')})`, questionIds)
    : [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const items = answerRows.map((row) => {
    const question = byId.get(row.question_id) || {};
    const snapshot = parseJson(row.question_snapshot, {});
    const result = answerRowResult(row, parseQuestion(Object.keys(snapshot).length ? snapshot : question));
    return {
      ...result,
      stem: snapshot.stem || question.stem || '',
      type: snapshot.type || question.type || '',
      levelId: question.level_id || null,
      options: Array.isArray(snapshot.options) ? snapshot.options : parseJson(question.options, []),
    };
  });
  const answered = items.length;
  const correct = items.filter((item) => item.isCorrect).length;
  const started = Date.parse(attempt.started_at);
  const ended = Date.parse(attempt.completed_at || nowIso());
  const durationSeconds = Number.isFinite(started) && Number.isFinite(ended) ? Math.max(0, Math.round((ended - started) / 1000)) : 0;
  return {
    attempt: attemptPayload,
    summary: {
      total: Number(attempt.total_count || 0),
      answered,
      correct,
      wrong: answered - correct,
      accuracy: accuracyOf(correct, answered),
      durationSeconds,
    },
    wrongQuestions: items.filter((item) => !item.isCorrect),
  };
}

export async function getWrongBook(user, packageId = null) {
  const { studentId, orgId } = identity(user);
  const wherePackage = packageId ? 'AND p.package_id=?' : '';
  const params = packageId ? [studentId, orgId, packageId] : [studentId, orgId];
  const rows = await arows(
    `SELECT p.*, q.type, q.stem, q.options, q.answer, q.explanation, q.knowledge_point, q.source_paper,
            l.unit_code, l.title AS level_title, l.product_line, l.sort AS level_sort
     FROM quiz_question_progress p
     JOIN quiz_questions q ON q.id=p.question_id AND q.status='PUBLISHED'
     JOIN quiz_levels l ON l.id=p.level_id AND l.status='PUBLISHED'
     JOIN quiz_packages pkg ON pkg.id=p.package_id AND pkg.status='PUBLISHED'
     WHERE p.student_id=? AND p.org_id=? AND p.last_correct=0 ${wherePackage}
     ORDER BY l.sort, q.sort`,
    params,
  );
  const items = rows.map((row) => {
    const question = parseQuestion(row);
    const correctAnswer = normalizeCorrectAnswer(question.type, question.answer);
    const lastAnswer = parseJson(row.last_answer, {});
    return {
      questionId: row.question_id,
      levelId: row.level_id,
      packageId: row.package_id,
      unitCode: row.unit_code,
      levelTitle: row.level_title,
      productLine: row.product_line,
      type: question.type,
      stem: question.stem,
      options: question.options,
      selectedAnswer: lastAnswer,
      selectedAnswerDisplay: answerDisplay(question.type, normalizeStudentAnswer(question.type, lastAnswer), question.options),
      correctAnswer,
      correctAnswerDisplay: answerDisplay(question.type, correctAnswer, question.options),
      explanation: question.explanation || '',
      lastAnsweredAt: row.last_answered_at,
    };
  });
  return { items, count: items.length };
}
