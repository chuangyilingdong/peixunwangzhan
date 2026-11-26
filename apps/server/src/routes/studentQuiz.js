// 学生「AI答题」HTTP 路由。挂到 student.js 的 handleStudent 里（在通用分支之前）。
//
// 路径前缀：/api/student/quiz/*
// 说明：这里的 part 是去掉 /api/student 之后的部分，例如 /quiz/overview。
import { errors } from '../lib.js';
import { getAttempt, getAttemptResult, getQuizPackage, getWrongBook, listQuizOverview, startLevelAttempt, startWrongAttempt, submitAttemptAnswer } from '../services/quiz.js';

function decode(value) {
  try { return decodeURIComponent(String(value)); } catch { return String(value); }
}

export async function handleStudentQuiz(ctx, part, method) {
  if (!part.startsWith('/quiz')) return null;
  const user = ctx.auth?.user;
  if (!user) throw errors.unauthorized();

  if (part === '/quiz/overview' && method === 'GET') return await listQuizOverview(user);
  if (part === '/quiz/wrong-book' && method === 'GET') {
    const packageId = ctx.search.get('packageId') || null;
    return await getWrongBook(user, packageId);
  }

  const packageMatch = part.match(/^\/quiz\/packages\/([^/]+)$/);
  if (packageMatch && method === 'GET') return await getQuizPackage(user, decode(packageMatch[1]));

  const wrongMatch = part.match(/^\/quiz\/packages\/([^/]+)\/attempts$/);
  if (wrongMatch && method === 'POST') {
    const mode = String(ctx.body?.mode || 'WRONG').toUpperCase();
    if (mode !== 'WRONG') throw errors.badRequest('答题课包只支持错题重做模式', 'QUIZ_ATTEMPT_MODE_INVALID');
    return await startWrongAttempt(user, decode(wrongMatch[1]));
  }

  const levelMatch = part.match(/^\/quiz\/levels\/([^/]+)\/attempts$/);
  if (levelMatch && method === 'POST') {
    const restart = ctx.body?.restart === true;
    return await startLevelAttempt(user, decode(levelMatch[1]), { restart });
  }

  const attemptMatch = part.match(/^\/quiz\/attempts\/([^/]+)$/);
  if (attemptMatch && method === 'GET') return await getAttempt(user, decode(attemptMatch[1]));

  const answerMatch = part.match(/^\/quiz\/attempts\/([^/]+)\/answers\/([^/]+)$/);
  if (answerMatch && method === 'PUT') {
    const body = ctx.body || {};
    const rawAnswer = Object.hasOwn(body, 'answer') ? body.answer : body;
    return await submitAttemptAnswer(user, decode(answerMatch[1]), decode(answerMatch[2]), rawAnswer);
  }

  const resultMatch = part.match(/^\/quiz\/attempts\/([^/]+)\/result$/);
  if (resultMatch && method === 'GET') return await getAttemptResult(user, decode(resultMatch[1]));

  return null;
}
