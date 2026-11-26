// 答题判分与答案序列化（纯函数，无数据库依赖）。
//
// 约定：
//   · options = [{ key: 'A', text: '...' }, ...]（判断题固定 √=正确、×=错误）
//   · answer  = { value: 'C' } | { values: ['A','B'] } | { accepted: ['...'] }
//   · 学生作答 = { value } | { values } | { text }
//
// ⚠️ 判分只能在服务端做。学生取题接口不下发 answer/explanation，
//    提交作答后才由这里算出对错并把正确答案/解析返回。
export const QUIZ_TYPES = Object.freeze(['SINGLE', 'MULTIPLE', 'JUDGE', 'FILL']);

export const JUDGE_OPTIONS = Object.freeze([
  Object.freeze({ key: '√', text: '正确' }),
  Object.freeze({ key: '×', text: '错误' }),
]);

export function judgeOptions() {
  return JUDGE_OPTIONS.map((item) => ({ ...item }));
}

const TYPE_ALIASES = new Map([
  ['单选', 'SINGLE'], ['单选题', 'SINGLE'], ['SINGLE', 'SINGLE'], ['SINGLE_CHOICE', 'SINGLE'],
  ['多选', 'MULTIPLE'], ['多选题', 'MULTIPLE'], ['MULTIPLE', 'MULTIPLE'], ['MULTIPLE_CHOICE', 'MULTIPLE'],
  ['判断', 'JUDGE'], ['判断题', 'JUDGE'], ['JUDGE', 'JUDGE'], ['TRUE_FALSE', 'JUDGE'],
  ['填空', 'FILL'], ['填空题', 'FILL'], ['FILL', 'FILL'], ['FILL_BLANK', 'FILL'],
]);

export function normalizeQuizType(value) {
  const key = String(value ?? '').trim();
  return TYPE_ALIASES.get(key) || TYPE_ALIASES.get(key.toUpperCase()) || null;
}

/** 题干归一化只用于导入幂等键：去首尾空白、合并连续空白，不改标点。 */
export function normalizeStem(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/** 填空题比对：全角 ASCII → 半角、去首尾空白、合并空白、忽略大小写、去尾部标点。 */
export function normalizeFillText(value) {
  return String(value ?? '')
    .replace(/[\uFF01-\uFF5E]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(/[。．.，,、；;：:！!？?]+$/g, '')
    .trim();
}

export function normalizeJudgeKey(value) {
  const text = String(value ?? '').trim().toUpperCase();
  if (['√', '✓', '对', '正确', 'T', 'TRUE', 'Y', 'YES', '1'].includes(text)) return '√';
  if (['×', '✗', 'X', '错', '错误', 'F', 'FALSE', 'N', 'NO', '0'].includes(text)) return '×';
  return text;
}

export function normalizeOptionKey(value) {
  return String(value ?? '').trim().toUpperCase();
}

export function normalizeMultiKeys(values) {
  const list = Array.isArray(values) ? values : [];
  return [...new Set(list.map((item) => normalizeOptionKey(item)).filter(Boolean))].sort();
}

/** 把题库里的 answer 归一成内部结构；无法识别时返回 null。 */
export function normalizeCorrectAnswer(type, value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  if (type === 'SINGLE' || type === 'JUDGE') {
    const key = type === 'JUDGE' ? normalizeJudgeKey(source.value ?? source.answer ?? value) : normalizeOptionKey(source.value ?? source.answer ?? value);
    return key ? { value: key } : null;
  }
  if (type === 'MULTIPLE') {
    const list = normalizeMultiKeys(source.values ?? source.value ?? value);
    return list.length ? { values: list } : null;
  }
  if (type === 'FILL') {
    const raw = source.accepted ?? source.values ?? source.value ?? value;
    const list = (Array.isArray(raw) ? raw : [raw])
      .map((item) => String(item ?? '').trim())
      .filter(Boolean);
    return list.length ? { accepted: [...new Set(list)] } : null;
  }
  return null;
}

/** 学生提交的作答 → 内部结构。只做形状归一，不判对错。 */
export function normalizeStudentAnswer(type, input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : { value: input };
  if (type === 'SINGLE') return { value: normalizeOptionKey(source.value) };
  if (type === 'JUDGE') return { value: normalizeJudgeKey(source.value) };
  if (type === 'MULTIPLE') return { values: normalizeMultiKeys(source.values ?? source.value) };
  if (type === 'FILL') return { text: String(source.text ?? source.value ?? '').trim() };
  return {};
}

export function isStudentAnswerEmpty(type, answer) {
  if (type === 'SINGLE' || type === 'JUDGE') return !answer?.value;
  if (type === 'MULTIPLE') return !(answer?.values || []).length;
  if (type === 'FILL') return !String(answer?.text || '').trim();
  return true;
}

/**
 * 判分。question.answer 必须是 normalizeCorrectAnswer 之后的结构。
 * 多选 v1 全对才得分；填空按可接受答案逐个归一化比对。
 */
export function gradeAnswer(question, studentAnswer) {
  const type = question.type;
  const correct = question.answer || {};
  if (type === 'SINGLE' || type === 'JUDGE') {
    return Boolean(studentAnswer?.value) && studentAnswer.value === correct.value;
  }
  if (type === 'MULTIPLE') {
    const selected = normalizeMultiKeys(studentAnswer?.values);
    const expected = normalizeMultiKeys(correct.values);
    return expected.length > 0 && selected.length === expected.length && selected.every((item, index) => item === expected[index]);
  }
  if (type === 'FILL') {
    const submitted = normalizeFillText(studentAnswer?.text);
    if (!submitted) return false;
    return (correct.accepted || []).some((item) => normalizeFillText(item) === submitted);
  }
  return false;
}

function optionText(options, key) {
  const found = (options || []).find((item) => normalizeOptionKey(item?.key) === normalizeOptionKey(key));
  return found?.text ? String(found.text) : String(key ?? '');
}

/** 给界面显示的答案文本：单选/判断给选项文案，多选给 A、B，填空给可接受答案。 */
export function answerDisplay(type, answer, options = []) {
  if (!answer) return '';
  if (type === 'SINGLE' || type === 'JUDGE') return optionText(options, answer.value);
  if (type === 'MULTIPLE') return (answer.values || []).map((key) => optionText(options, key)).join('、');
  if (type === 'FILL') return (answer.accepted || []).join(' / ');
  return '';
}

/** 学生侧题目对象：默认不带答案/解析，只有已作答的题才由服务端显式带上。 */
export function publicQuestion(question, { includeAnswer = false } = {}) {
  const payload = {
    id: question.id,
    type: question.type,
    stem: question.stem,
    options: Array.isArray(question.options) ? question.options : [],
    score: Number(question.score || 1),
    sort: Number(question.sort || 0),
    knowledgePoint: question.knowledgePoint || question.knowledge_point || '',
    sourcePaper: question.sourcePaper || question.source_paper || '',
  };
  if (includeAnswer) {
    payload.correctAnswer = question.answer || null;
    payload.correctAnswerDisplay = answerDisplay(question.type, question.answer, payload.options);
    payload.explanation = question.explanation || '';
  }
  return payload;
}
