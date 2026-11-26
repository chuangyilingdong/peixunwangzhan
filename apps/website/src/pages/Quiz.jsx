// 学生端「AI答题」：我的答题 → 课题列表 → 答题器 → 结果。
//
// 产品口径（2026-11）：
//   · 平台一套题库，所有学生可见；每个课题就是一个类目/关卡。
//   · 即时判分 + 静态解析；答题过程自动保存，退出可接着答。
//   · 错题本 = 最近一次答错的题；重做答对后自动移出。
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Empty, ErrorState, Icon, Loading, Notice, PageHeader, useData } from '@platform/shared';

const TYPE_LABELS = { SINGLE: '单选', MULTIPLE: '多选', JUDGE: '判断', FILL: '填空' };
const STATUS_LABELS = { NOT_STARTED: '未开始', IN_PROGRESS: '进行中', COMPLETED: '已完成' };

function typeLabel(type) {
  return TYPE_LABELS[type] || type || '题目';
}

function statusLabel(status) {
  return STATUS_LABELS[status] || status || '';
}

function percentOf(answered, total) {
  return total > 0 ? Math.round((answered / total) * 100) : 0;
}

function groupLevels(levels, categories = []) {
  const order = new Map(categories.map((item, index) => [item.id || `name:${item.name}`, index]));
  const names = new Map(categories.map((item) => [item.id || `name:${item.name}`, item.name]));
  const groups = new Map();
  for (const level of levels) {
    const key = level.categoryId || `name:${level.categoryName || level.productLine || '未分类'}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        name: names.get(key) || level.categoryName || level.productLine || '未分类',
        levels: [],
      });
    }
    groups.get(key).levels.push(level);
  }
  return [...groups.values()].sort((a, b) => {
    const ai = order.has(a.key) ? order.get(a.key) : 99;
    const bi = order.has(b.key) ? order.get(b.key) : 99;
    return ai - bi || a.name.localeCompare(b.name);
  });
}

function levelActionLabel(progress) {
  if (progress.lastAttemptStatus === 'IN_PROGRESS') return '继续答题';
  if (progress.status === 'COMPLETED') return '再做一次';
  if (progress.answered > 0) return '继续答题';
  return '开始答题';
}

export function QuizEntryCard({ api }) {
  const overview = useData(() => api.get('student/quiz/overview'), [api]);
  const summary = overview.data?.summary;
  const packages = overview.data?.packages || [];
  const percent = percentOf(summary?.answeredCount || 0, summary?.questionCount || 0);
  // 只有一套题库时直接进课题列表（少一次点击）；多套时先到「我的答题」列表。
  const target = packages.length === 1 ? `/quiz/packages/${encodeURIComponent(packages[0].id)}` : '/quiz';
  return <Link to={target} className='quiz-entry-card' data-testid='quiz-entry-card'>
    <div className='quiz-entry-card__mark'><Icon name='spark' size={22} /></div>
    <div className='quiz-entry-card__body'>
      <span className='eyebrow'>答题闯关</span>
      <h2>AI答题</h2>
      <p>{overview.loading ? '正在读取题库…' : overview.error ? '从题库开始练习' : summary?.questionCount ? `${summary.levelCount} 个课题 · ${summary.questionCount} 道题` : '题库准备中'}</p>
      {summary?.questionCount ? <>
        <div className='quiz-entry-card__bar'><span style={{ width: `${percent}%` }} /></div>
        <small>已答 {summary.answeredCount}/{summary.questionCount} · 正确率 {summary.accuracy}%</small>
      </> : null}
    </div>
    <span className='quiz-entry-card__cta'>去答题 <Icon name='arrowRight' size={14} /></span>
  </Link>;
}

export function QuizHomePage({ api }) {
  const navigate = useNavigate();
  const overview = useData(() => api.get('student/quiz/overview'), [api]);
  if (overview.loading) return <main className='inner quiz-page'><Loading label='正在读取我的答题…' /></main>;
  if (overview.error) return <main className='inner quiz-page'><ErrorState error={overview.error} onRetry={overview.refresh} /></main>;
  const packages = overview.data?.packages || [];
  const summary = overview.data?.summary || {};

  return <main className='inner quiz-page'>
    <PageHeader
      eyebrow='AI答题'
      title='我的答题'
      description='选一个课题开始练习；每题提交后立刻判分，答完可以看解析，退出后进度还在。'
      actions={<Link className='secondary-button' to='/learn'><Icon name='arrowLeft' size={14} /> 返回我的课程</Link>}
    />
    {!packages.length ? <Empty title='题库还没发布' body='平台上传题库后，这里会出现答题课包。' /> : <>
      <section className='quiz-summary-band'>
        <div><span>已答</span><strong>{summary.answeredCount || 0}<small> / {summary.questionCount || 0}</small></strong></div>
        <div><span>正确率</span><strong>{summary.accuracy || 0}<small>%</small></strong></div>
        <div><span>错题</span><strong>{summary.wrongCount || 0}</strong></div>
      </section>
      <section className='quiz-package-list'>
        {packages.map((pkg) => <article className='quiz-package-card' key={pkg.id}>
          <div className='quiz-package-card__head'>
            <div><span className='eyebrow'>答题课包</span><h2>{pkg.title}</h2></div>
            <span className={`status ${pkg.progress.status === 'COMPLETED' ? 'success' : pkg.progress.status === 'IN_PROGRESS' ? 'warning' : 'muted'}`}>{statusLabel(pkg.progress.status)}</span>
          </div>
          <p>{pkg.description || '按课题练习，逐题判分，随时接着答。'}</p>
          <div className='quiz-package-card__meta'>
            <span>{pkg.levelCount} 个课题</span><span>{pkg.questionCount} 道题</span>
            <span>正确率 {pkg.progress.accuracy}%</span>
            {pkg.progress.wrong ? <span className='quiz-wrong-count'>错题 {pkg.progress.wrong}</span> : null}
          </div>
          <div className='quiz-progress'><span style={{ width: `${pkg.progress.percent}%` }} /></div>
          <div className='quiz-package-card__foot'>
            <span className='muted'>已答 {pkg.progress.answered}/{pkg.progress.total}</span>
            <Link className='primary-button' to={pkg.progress.lastAttemptId ? `/quiz/attempts/${encodeURIComponent(pkg.progress.lastAttemptId)}` : `/quiz/packages/${encodeURIComponent(pkg.id)}`}>
              {pkg.progress.lastAttemptId ? '继续答题' : '进入题库'}
            </Link>
          </div>
        </article>)}
      </section>
    </>}
  </main>;
}

export function QuizPackagePage({ api }) {
  const { packageId } = useParams();
  const navigate = useNavigate();
  const detail = useData(() => api.get(`student/quiz/packages/${encodeURIComponent(packageId)}`), [api, packageId]);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [activeCategory, setActiveCategory] = useState('ALL');
  const categories = useMemo(() => detail.data?.categories || [], [detail.data?.categories]);
  const groups = useMemo(() => groupLevels(detail.data?.levels || [], categories), [detail.data?.levels, categories]);
  const visibleGroups = activeCategory === 'ALL' ? groups : groups.filter((group) => group.key === activeCategory);

  async function startLevel(level) {
    setBusy(level.id); setMessage('');
    try {
      const restart = level.progress.status === 'COMPLETED' && level.progress.lastAttemptStatus !== 'IN_PROGRESS';
      const result = await api.post(`student/quiz/levels/${encodeURIComponent(level.id)}/attempts`, { restart });
      navigate(`/quiz/attempts/${encodeURIComponent(result.attemptId)}`);
    } catch (error) {
      setMessage(error.message || '开始答题失败');
    } finally {
      setBusy('');
    }
  }

  async function startWrong() {
    setBusy('wrong'); setMessage('');
    try {
      const result = await api.post(`student/quiz/packages/${encodeURIComponent(packageId)}/attempts`, { mode: 'WRONG' });
      navigate(`/quiz/attempts/${encodeURIComponent(result.attemptId)}`);
    } catch (error) {
      setMessage(error.message || '错题本暂时打不开');
    } finally {
      setBusy('');
    }
  }

  // 返回链接必须在 loading/error 时也在：用户从答题页退出后第一眼就能点回「我的答题」，
  // 不用等课题接口回来（用户报过“要点两次才能返回”）。
  const pkg = detail.data?.package || null;
  const header = <PageHeader
    eyebrow='我的答题'
    title={pkg?.title || '答题课包'}
    description={pkg?.description || (detail.loading ? '正在读取课题…' : '按课题练习；答完自动保存。')}
    actions={<Link className='secondary-button' to='/learn'><Icon name='arrowLeft' size={14} /> 返回我的课程</Link>}
  />;
  if (detail.loading) return <main className='inner quiz-page'>{header}<Loading label='正在读取课题…' /></main>;
  if (detail.error) return <main className='inner quiz-page'>{header}<ErrorState error={detail.error} onRetry={detail.refresh} /></main>;
  if (!detail.data) return <main className='inner quiz-page'>{header}<Empty title='题库不存在' body='可能已下架。' /></main>;
  const progress = detail.data.progress || {};

  return <main className='inner quiz-page'>
    {header}
    {message ? <Notice tone='danger'>{message}</Notice> : null}
    <section className='quiz-summary-band'>
      <div><span>总进度</span><strong>{progress.answered || 0}<small> / {progress.total || 0}</small></strong></div>
      <div><span>正确率</span><strong>{progress.accuracy || 0}<small>%</small></strong></div>
      <div><span>错题</span><strong>{progress.wrong || 0}</strong></div>
    </section>
    {progress.wrong ? <section className='quiz-wrong-banner'>
      <div><strong>错题本里有 {progress.wrong} 道题</strong><p>重做一遍，答对后会自动移出。</p></div>
      <button className='primary-button' disabled={busy === 'wrong'} onClick={startWrong}><Icon name='rotate' size={14} /> {busy === 'wrong' ? '正在打开…' : '重做错题'}</button>
    </section> : null}
    <div className='quiz-category-filter' role='tablist' aria-label='题目分类'>
      <button type='button' role='tab' aria-selected={activeCategory === 'ALL'} className={activeCategory === 'ALL' ? 'is-active' : ''} onClick={() => setActiveCategory('ALL')}>
        <Icon name='filter' size={14} /> 全部 <span>{detail.data.levels.length}</span>
      </button>
      {groups.map((group) => <button
        type='button'
        role='tab'
        key={group.key}
        aria-selected={activeCategory === group.key}
        className={activeCategory === group.key ? 'is-active' : ''}
        onClick={() => setActiveCategory(group.key)}
      >
        <Icon name='tags' size={14} /> {group.name} <span>{group.levels.length}</span>
      </button>)}
    </div>
    {visibleGroups.length ? visibleGroups.map((group) => <section className='quiz-level-section' key={group.key}>
      <div className='quiz-section-heading'><h2>{group.name}</h2><span className='muted'>{group.levels.length} 个课题</span></div>
      <div className='quiz-level-grid'>
        {group.levels.map((level) => <article className='quiz-level-card' key={level.id}>
          <div className='quiz-level-card__head'>
            <span className='quiz-level-code'>{level.unitCode}</span>
            <h3>{level.title}</h3>
          </div>
          <p className='quiz-level-card__meta'>{level.questionCount} 题 · 正确率 {level.progress.accuracy}%</p>
          <div className='quiz-progress'><span style={{ width: `${level.progress.percent}%` }} /></div>
          <div className='quiz-level-card__foot'>
            <span className={`status ${level.progress.status === 'COMPLETED' ? 'success' : level.progress.status === 'IN_PROGRESS' ? 'warning' : 'muted'}`}>
              {statusLabel(level.progress.status)}
            </span>
            <button className={level.progress.answered ? 'secondary-button' : 'primary-button'} disabled={busy === level.id} onClick={() => startLevel(level)}>
              {busy === level.id ? '正在打开…' : levelActionLabel(level.progress)}
            </button>
          </div>
        </article>)}
      </div>
    </section>) : <Empty title='这个题库还没有课题' body='平台导入题目后会显示在这里。' />}
  </main>;
}

function initialSelection(question) {
  if (!question) return { value: '' };
  if (question.type === 'MULTIPLE') return { values: question.selectedAnswer?.values || [] };
  if (question.type === 'FILL') return {};
  return { value: question.selectedAnswer?.value || '' };
}

export function QuizAttemptPage({ api }) {
  const { attemptId } = useParams();
  const navigate = useNavigate();
  const attempt = useData(() => api.get(`student/quiz/attempts/${encodeURIComponent(attemptId)}`), [api, attemptId]);
  const [questions, setQuestions] = useState([]);
  const [attemptInfo, setAttemptInfo] = useState(null);
  const [index, setIndex] = useState(0);
  const [selected, setSelected] = useState({ value: '' });
  const [fillText, setFillText] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const initialized = useRef(false);

  useEffect(() => {
    if (!attempt.data) return;
    const nextQuestions = attempt.data.questions || [];
    setQuestions(nextQuestions);
    setAttemptInfo(attempt.data.attempt || null);
    if (!initialized.current) {
      const found = nextQuestions.findIndex((item) => item.id === attempt.data.currentQuestionId);
      setIndex(found >= 0 ? found : 0);
      initialized.current = true;
    }
  }, [attempt.data]);

  const current = questions[index] || null;
  useEffect(() => {
    if (!current) return;
    setSelected(initialSelection(current));
    setFillText(current.selectedAnswer?.text || '');
    setMessage('');
  }, [current?.id, current?.answered]); // eslint-disable-line react-hooks/exhaustive-deps

  if (attempt.loading && !attemptInfo) return <main className='inner quiz-page'><Loading label='正在打开答题…' /></main>;
  if (attempt.error) return <main className='inner quiz-page'><ErrorState error={attempt.error} onRetry={attempt.refresh} /></main>;
  if (!current) return <main className='inner quiz-page'><Empty title='这次练习没有题目' body='返回课题列表重新开始。' /></main>;

  const answered = Boolean(current.answered);
  const total = Number(attemptInfo?.totalCount || questions.length || 0);
  const answeredCount = Number(attemptInfo?.answeredCount || questions.filter((item) => item.answered).length);
  const completed = attemptInfo?.status === 'COMPLETED';
  const isMultiple = current.type === 'MULTIPLE';
  const isFill = current.type === 'FILL';
  const canSubmit = !answered && !busy && (isFill ? fillText.trim().length > 0 : isMultiple ? (selected.values || []).length > 0 : Boolean(selected.value));

  function toggleOption(key) {
    if (answered) return;
    if (isMultiple) {
      const values = new Set(selected.values || []);
      if (values.has(key)) values.delete(key); else values.add(key);
      setSelected({ values: [...values].sort() });
    } else {
      setSelected({ value: key });
    }
  }

  async function submit() {
    if (!canSubmit) return;
    setBusy(true); setMessage('');
    try {
      const payload = isFill ? { text: fillText.trim() } : selected;
      const result = await api.put(`student/quiz/attempts/${encodeURIComponent(attemptId)}/answers/${encodeURIComponent(current.id)}`, { answer: payload });
      setQuestions((list) => list.map((item) => item.id === current.id ? { ...item, ...result, answered: true } : item));
      setAttemptInfo((old) => ({ ...(old || {}), ...(result.attempt || {}) }));
    } catch (error) {
      setMessage(error.message || '提交失败');
    } finally {
      setBusy(false);
    }
  }

  function goNext() {
    if (index < questions.length - 1) setIndex(index + 1);
    else if (completed) navigate(`/quiz/attempts/${encodeURIComponent(attemptId)}/result`);
  }

  return <main className='inner quiz-page quiz-player-page'>
    <div className='quiz-player-top'>
      <Link className='secondary-button' to={`/quiz/packages/${encodeURIComponent(attemptInfo?.packageId || '')}`}><Icon name='arrowLeft' size={14} /> 退出</Link>
      <div className='quiz-player-title'>
        <span>{attemptInfo?.packageTitle || 'AI答题'}</span>
        <strong>{attemptInfo?.levelTitle || '答题'}</strong>
      </div>
      <span className='quiz-player-count'>{answeredCount} / {total}</span>
    </div>
    <div className='quiz-progress quiz-progress--player'><span style={{ width: `${percentOf(answeredCount, total)}%` }} /></div>

    <article className='quiz-question-card'>
      <div className='quiz-question-head'>
        <span className='quiz-type-badge'>{typeLabel(current.type)}</span>
        <span className='muted'>第 {index + 1} / {questions.length} 题</span>
      </div>
      <h1>{current.stem}</h1>
      <div className={`quiz-options ${isFill ? 'quiz-options--fill' : ''}`}>
        {isFill ? <input
          className='quiz-fill-input'
          value={fillText}
          disabled={answered}
          placeholder='填写答案'
          onChange={(event) => setFillText(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') submit(); }}
        /> : (current.options || []).map((option) => {
          const chosen = isMultiple ? (selected.values || []).includes(option.key) : selected.value === option.key;
          const correctKeys = new Set(isMultiple ? (current.correctAnswer?.values || []) : current.correctAnswer?.value ? [current.correctAnswer.value] : []);
          const chosenKeys = new Set(isMultiple ? (current.selectedAnswer?.values || []) : current.selectedAnswer?.value ? [current.selectedAnswer.value] : []);
          const isCorrectOption = answered && correctKeys.has(option.key);
          const isWrongOption = answered && chosenKeys.has(option.key) && !correctKeys.has(option.key);
          return <button
            type='button'
            key={option.key}
            className={`quiz-option ${chosen ? 'is-selected' : ''} ${isCorrectOption ? 'is-correct' : ''} ${isWrongOption ? 'is-wrong' : ''} ${answered && !isCorrectOption && !isWrongOption ? 'is-muted' : ''}`}
            disabled={answered}
            onClick={() => toggleOption(option.key)}
          >
            {current.type === 'JUDGE' ? null : <span className='quiz-option-key'>{option.key}</span>}
            <span>{option.text}</span>
          </button>;
        })}
      </div>

      {message ? <Notice tone='danger'>{message}</Notice> : null}
      {answered ? <div className={`quiz-feedback ${current.isCorrect ? 'is-correct' : 'is-wrong'}`}>
        <strong><Icon name={current.isCorrect ? 'checkCircle' : 'xCircle'} size={18} /> {current.isCorrect ? '回答正确' : '回答错误'}</strong>
        <p>你的答案：{current.selectedAnswerDisplay || '—'}</p>
        <p>正确答案：{current.correctAnswerDisplay || '—'}</p>
        {current.explanation ? <p className='quiz-explanation'>解析：{current.explanation}</p> : null}
      </div> : <div className='quiz-submit-row'>
        <button className='primary-button' disabled={!canSubmit} onClick={submit}><Icon name='check' size={14} /> {busy ? '正在提交…' : '提交答案'}</button>
      </div>}

      <div className='quiz-player-foot'>
        <button className='secondary-button' disabled={index <= 0} onClick={() => setIndex(index - 1)}><Icon name='chevronLeft' size={14} /> 上一题</button>
        <div>
          {answered && index < questions.length - 1 ? <button className='primary-button' onClick={goNext}>下一题 <Icon name='chevronRight' size={14} /></button> : null}
          {completed || (answered && index === questions.length - 1) ? <button className='primary-button' onClick={() => navigate(`/quiz/attempts/${encodeURIComponent(attemptId)}/result`)}><Icon name='award' size={14} /> 查看结果</button> : null}
        </div>
      </div>
    </article>
  </main>;
}

export function QuizResultPage({ api }) {
  const { attemptId } = useParams();
  const navigate = useNavigate();
  const result = useData(() => api.get(`student/quiz/attempts/${encodeURIComponent(attemptId)}/result`), [api, attemptId]);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');

  async function retryWrong() {
    const packageId = result.data?.attempt?.packageId;
    if (!packageId) return;
    setBusy('wrong'); setMessage('');
    try {
      const next = await api.post(`student/quiz/packages/${encodeURIComponent(packageId)}/attempts`, { mode: 'WRONG' });
      navigate(`/quiz/attempts/${encodeURIComponent(next.attemptId)}`);
    } catch (error) {
      setMessage(error.message || '错题本暂时打不开');
    } finally {
      setBusy('');
    }
  }

  async function retryLevel() {
    const levelId = result.data?.attempt?.levelId;
    if (!levelId) return;
    setBusy('retry'); setMessage('');
    try {
      const next = await api.post(`student/quiz/levels/${encodeURIComponent(levelId)}/attempts`, { restart: true });
      navigate(`/quiz/attempts/${encodeURIComponent(next.attemptId)}`);
    } catch (error) {
      setMessage(error.message || '重新开始失败');
    } finally {
      setBusy('');
    }
  }

  if (result.loading) return <main className='inner quiz-page'><Loading label='正在结算…' /></main>;
  if (result.error) return <main className='inner quiz-page'><ErrorState error={result.error} onRetry={result.refresh} /></main>;
  if (!result.data) return <main className='inner quiz-page'><Empty title='没有找到这次答题' body='返回我的答题重新开始。' /></main>;
  const { attempt, summary, wrongQuestions } = result.data;
  const accuracy = Number(summary?.accuracy || 0);
  const seconds = Number(summary?.durationSeconds || 0);
  const durationText = seconds < 60 ? `${Math.max(1, seconds)} 秒` : `${Math.round(seconds / 60)} 分钟`;

  return <main className='inner quiz-page quiz-result-page'>
    <PageHeader
      eyebrow={attempt.levelTitle || '答题结果'}
      title='答题结果'
      description={`${attempt.packageTitle || ''}${attempt.unitCode ? ` · ${attempt.unitCode}` : ''}`}
      actions={<Link className='secondary-button' to={`/quiz/packages/${encodeURIComponent(attempt.packageId)}`}><Icon name='arrowLeft' size={14} /> 返回课题</Link>}
    />
    {message ? <Notice tone='danger'>{message}</Notice> : null}
    <section className='quiz-result-hero'>
      <div className='quiz-result-score'><strong>{accuracy}<small>%</small></strong><span>正确率</span></div>
      <div className='quiz-result-stats'>
        <div><span>答对</span><strong>{summary?.correct || 0}</strong></div>
        <div><span>答错</span><strong>{summary?.wrong || 0}</strong></div>
        <div><span>已答</span><strong>{summary?.answered || 0}/{summary?.total || 0}</strong></div>
        <div><span>用时</span><strong>{durationText}</strong></div>
      </div>
    </section>
    {attempt.status !== 'COMPLETED' ? <Notice tone='info'>这次练习还没答完，可以回去接着答。<Link to={`/quiz/attempts/${encodeURIComponent(attempt.id)}`}>继续答题</Link></Notice> : null}
    <div className='quiz-result-actions'>
      {summary?.wrong ? <button className='primary-button' disabled={busy === 'wrong'} onClick={retryWrong}><Icon name='rotate' size={14} /> {busy === 'wrong' ? '正在打开…' : '重做错题'}</button> : null}
      {attempt.levelId ? <button className='secondary-button' disabled={busy === 'retry'} onClick={retryLevel}><Icon name='play' size={14} /> {busy === 'retry' ? '正在开始…' : '再练一次'}</button> : null}
    </div>
    <section className='quiz-wrong-list'>
      <div className='quiz-section-heading'><h2><Icon name='clipboard' size={16} /> 错题回顾</h2><span className='muted'>{wrongQuestions?.length || 0} 道</span></div>
      {wrongQuestions?.length ? wrongQuestions.map((item) => <article className='quiz-wrong-item' key={item.questionId}>
        <div className='quiz-question-head'><span className='quiz-type-badge'>{typeLabel(item.type)}</span></div>
        <h3>{item.stem}</h3>
        <p>你的答案：{item.selectedAnswerDisplay || '—'}</p>
        <p>正确答案：{item.correctAnswerDisplay || '—'}</p>
        {item.explanation ? <p className='quiz-explanation'>解析：{item.explanation}</p> : null}
      </article>) : <Empty title='没有错题' body='这次全部答对了。' />}
    </section>
  </main>;
}
