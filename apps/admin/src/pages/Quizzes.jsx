// 平台端「AI答题」：题库列表 / 详情 / CSV 导入 / 上下架。
//
// 产品口径（2026-11）：
//   · 平台上传一套题库，所有学生账号可见；没有机构分配、没有学生授权。
//   · 解析只用题目里的静态「解析」，不接 AI。
//   · 支持逐题编辑；批量更新仍可改 CSV 重新导入。
import { useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import readXlsxFile from 'read-excel-file';
import {
  Empty,
  ErrorState,
  Icon,
  Loading,
  MetricCard,
  Notice,
  PageHeader,
  Panel,
  apiBase,
  formatDate,
  readSession,
  useData,
} from '@platform/shared';

function statusText(status) {
  if (status === 'PUBLISHED') return '已发布';
  if (status === 'ARCHIVED') return '已下架';
  if (status === 'DRAFT') return '草稿';
  return status || '未知';
}

async function uploadQuizCsv({ packageId, title, description, file, dryRun }) {
  const form = new FormData();
  form.append('file', file);
  if (packageId) form.append('packageId', packageId);
  if (title) form.append('title', title);
  if (description) form.append('description', description);
  const token = readSession()?.token || '';
  const response = await fetch(`${apiBase()}/admin/quizzes/import?dryRun=${dryRun ? 1 : 0}`, {
    method: 'POST',
    body: form,
    credentials: 'include',
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok || payload?.success === false) {
    throw new Error(payload?.error?.message || `导入失败（HTTP ${response.status}）`);
  }
  return payload?.data ?? payload;
}

function rowsToCsv(rows) {
  return rows.map((row) => row.map((cell) => {
    const text = cell == null ? '' : String(cell);
    return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  }).join(',')).join('\n');
}

function QuizImportPanel({ packageId = null, onImported }) {
  const [file, setFile] = useState(null);
  const [sourceName, setSourceName] = useState('');
  const [parsing, setParsing] = useState(false);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [preview, setPreview] = useState(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  async function pickFile(selected) {
    if (!selected) return;
    setPreview(null); setMessage(''); setSourceName('');
    if (!/\.xlsx$/i.test(selected.name)) {
      setFile(selected);
      setSourceName(selected.name);
      return;
    }
    // xlsx 在浏览器里先转成 CSV，再走服务端同一套导入/校验/审计。
    setParsing(true);
    try {
      const rows = await readXlsxFile(selected);
      const csv = rowsToCsv(rows);
      if (!csv.trim()) throw new Error('工作表是空的');
      setFile(new File([csv], selected.name.replace(/\.xlsx$/i, '.csv'), { type: 'text/csv' }));
      setSourceName(selected.name);
    } catch (error) {
      setFile(null);
      setMessage(`Excel 解析失败：${error.message || '请另存为 CSV 再试'}`);
    } finally {
      setParsing(false);
    }
  }

  async function run(dryRun) {
    if (!file) { setMessage('请先选择 CSV / XLSX 文件'); return; }
    setBusy(true); setMessage('');
    try {
      const result = await uploadQuizCsv({ packageId, title, description, file, dryRun });
      if (dryRun) {
        setPreview(result);
        setMessage(result.valid ? '校验通过，可以确认导入。' : '校验未通过，请按下面的错误行修正 CSV。');
      } else {
        setPreview(null);
        setMessage(`导入完成：${Number(result.levelCount) || 0} 个课题、${Number(result.questionCount) || 0} 道题。`);
        onImported?.(result);
      }
    } catch (error) {
      setMessage(error.message || '导入失败');
    } finally {
      setBusy(false);
    }
  }

  return <Panel title="导入题库（CSV / XLSX）" className="quiz-import-panel">
    <p className="muted">
      直接选 Excel（.xlsx，第一张表为题库）或 CSV 都可以。列名：单元、课题、题型、知识点、题干、选项A–D、答案、来源卷、解析。
      判断题答案填 √/×；多选题答案填 ABD 这种字母串；填空题多个可接受答案用 | 分隔。导入成功后学生立即可见。
    </p>
    {!packageId ? <div className="form-grid">
      <label><span>题库名称</span><input value={title} placeholder="例如：青少年AI课程32节练习题库" onChange={(event) => setTitle(event.target.value)} /></label>
      <label><span>说明（可选）</span><input value={description} placeholder="展示在学生「我的答题」页" onChange={(event) => setDescription(event.target.value)} /></label>
    </div> : null}
    <div className="row-actions">
      <input type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(event) => pickFile(event.target.files?.[0] || null)} />
      <button className="secondary-button" disabled={busy || parsing || !file} onClick={() => run(true)}>预览</button>
      <button className="primary-button" disabled={busy || parsing || !file || !preview?.valid} onClick={() => run(false)}>确认导入</button>
    </div>
    {parsing ? <p className="muted">正在读取 Excel…</p> : null}
    {sourceName ? <p className="muted">已选择：{sourceName}{sourceName.toLowerCase().endsWith('.xlsx') ? '（已转成 CSV 预览）' : ''}</p> : null}
    {message ? <Notice tone={preview && !preview.valid ? 'danger' : 'info'}>{message}</Notice> : null}
    {preview ? <div className="quiz-import-preview">
      <div className="quiz-import-summary">
        <span>课题 <strong>{preview.levelCount}</strong></span>
        <span>题目 <strong>{preview.questionCount}</strong></span>
        <span>警告 <strong>{preview.warnings?.length || 0}</strong></span>
        <span>错误 <strong>{preview.errors?.length || 0}</strong></span>
      </div>
      {preview.errors?.length ? <div className="table-wrap"><table><thead><tr><th>行</th><th>字段</th><th>问题</th></tr></thead><tbody>
        {preview.errors.slice(0, 50).map((item, index) => <tr key={`error-${index}`}><td>{item.row || '—'}</td><td>{item.field || '—'}</td><td>{item.message}</td></tr>)}
      </tbody></table></div> : null}
      {preview.warnings?.length ? <p className="muted">警告：{preview.warnings.slice(0, 5).map((item) => `第 ${item.row} 行 ${item.field}：${item.message}`).join('；')}{preview.warnings.length > 5 ? ' …' : ''}</p> : null}
      <div className="table-wrap"><table><thead><tr><th>单元</th><th>课题</th><th>产品线</th><th>题量</th></tr></thead><tbody>
        {preview.levels?.map((level) => <tr key={level.unitCode}><td>{level.unitCode}</td><td>{level.title}</td><td>{level.productLine || '—'}</td><td>{level.questionCount}</td></tr>)}
      </tbody></table></div>
    </div> : null}
  </Panel>;
}

export function QuizListPage({ api }) {
  const navigate = useNavigate();
  const list = useData(() => api.get('admin/quizzes'), [api]);
  const [showImport, setShowImport] = useState(false);
  const items = list.data?.items || [];

  return <>
    <PageHeader
      eyebrow="课包与课程"
      title="AI答题"
      description="平台上传一套答题题库，所有学生账号在「我的答题」和灵动学习页可见。"
      actions={<button className="primary-button" onClick={() => setShowImport((open) => !open)}><Icon name="upload" size={14} /> {showImport ? '收起导入' : '导入题库'}</button>}
    />
    {showImport || !items.length ? <QuizImportPanel packageId={items.length === 1 ? items[0].id : null} onImported={() => list.refresh()} /> : null}
    {list.loading ? <Loading label="正在读取题库…" /> : list.error ? <ErrorState error={list.error} onRetry={list.refresh} /> : items.length ? (
      <Panel title="题库列表">
        <div className="table-wrap"><table>
          <thead><tr><th>题库</th><th>课题</th><th>题目</th><th>状态</th><th>更新时间</th><th>操作</th></tr></thead>
          <tbody>{items.map((item) => <tr key={item.id}>
            <td><strong>{item.title}</strong><div className="muted">{item.description || '—'}</div></td>
            <td>{item.levelCount}</td>
            <td>{item.questionCount}</td>
            <td><span className={`status ${item.status === 'PUBLISHED' ? 'success' : 'muted'}`}>{statusText(item.status)}</span></td>
            <td>{formatDate(item.updatedAt)}</td>
            <td><button className="text-button" onClick={() => navigate(`/quizzes/${encodeURIComponent(item.id)}`)}>查看 / 导入</button></td>
          </tr>)}</tbody>
        </table></div>
      </Panel>
    ) : <Empty title="还没有题库" body="选择 CSV 文件后点「预览」，确认无误再导入。" />}
  </>;
}

const EDIT_TYPE_OPTIONS = [['SINGLE', '单选'], ['MULTIPLE', '多选'], ['JUDGE', '判断'], ['FILL', '填空']];

function QuestionEditModal({ api, question, onClose, onSaved }) {
  const initialOptions = Array.isArray(question.options) ? question.options : [];
  const [type, setType] = useState(question.type);
  const [stem, setStem] = useState(question.stem || '');
  const [explanation, setExplanation] = useState(question.explanation || '');
  const [knowledgePoint, setKnowledgePoint] = useState(question.knowledgePoint || '');
  const [sourcePaper, setSourcePaper] = useState(question.sourcePaper || '');
  const [options, setOptions] = useState(() => ['A', 'B', 'C', 'D'].map((key) => ({
    key,
    text: initialOptions.find((item) => item.key === key)?.text || '',
  })));
  const [answerValue, setAnswerValue] = useState(question.answer?.value || '');
  const [answerValues, setAnswerValues] = useState(question.answer?.values || []);
  const [acceptedText, setAcceptedText] = useState((question.answer?.accepted || []).join(' | '));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const choice = type === 'SINGLE' || type === 'MULTIPLE';
  const visibleOptions = options.filter((item) => item.text.trim());

  function changeType(next) {
    setType(next);
    setMessage('');
    if (next === 'JUDGE') setAnswerValue('√');
    else if (next !== 'SINGLE') setAnswerValue('');
    if (next !== 'MULTIPLE') setAnswerValues([]);
  }

  function updateOption(key, text) {
    setOptions((list) => list.map((item) => (item.key === key ? { ...item, text } : item)));
  }

  function toggleMulti(key) {
    setAnswerValues((list) => (list.includes(key) ? list.filter((item) => item !== key) : [...list, key].sort()));
  }

  async function save() {
    setBusy(true); setMessage('');
    try {
      const answer = type === 'MULTIPLE'
        ? { values: answerValues }
        : type === 'FILL'
          ? { accepted: acceptedText.split(/[|｜]/).map((item) => item.trim()).filter(Boolean) }
          : { value: answerValue };
      await api.put(`admin/quizzes/questions/${encodeURIComponent(question.id)}`, {
        type,
        stem,
        explanation,
        knowledgePoint,
        sourcePaper,
        options: choice ? visibleOptions : [],
        answer,
      });
      onSaved?.();
      onClose?.();
    } catch (error) {
      setMessage(error.message || '保存失败');
    } finally {
      setBusy(false);
    }
  }

  return <div className="admin-modal-backdrop" role="dialog" aria-modal="true" aria-label="编辑题目">
    <div className="admin-modal quiz-question-edit">
      <header><h2>编辑题目</h2><button className="text-button" type="button" onClick={onClose}>关闭 ×</button></header>
      <label>题型
        <select value={type} onChange={(event) => changeType(event.target.value)}>
          {EDIT_TYPE_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label>题干<textarea value={stem} onChange={(event) => setStem(event.target.value)} /></label>
      {choice ? <div className="quiz-edit-options">
        {options.map((option) => <div className="quiz-edit-option" key={option.key}>
          <span className="quiz-level-admin__code">{option.key}</span>
          <input value={option.text} placeholder={`选项 ${option.key}`} onChange={(event) => updateOption(option.key, event.target.value)} />
        </div>)}
      </div> : null}
      {type === 'SINGLE' ? <label>正确答案
        <select value={answerValue} onChange={(event) => setAnswerValue(event.target.value)}>
          <option value="">请选择</option>
          {visibleOptions.map((option) => <option key={option.key} value={option.key}>{option.key}. {option.text}</option>)}
        </select>
      </label> : null}
      {type === 'MULTIPLE' ? <div className="quiz-edit-answer"><span>正确答案（多选）</span>
        {visibleOptions.map((option) => <label className="quiz-edit-check" key={option.key}>
          <input type="checkbox" checked={answerValues.includes(option.key)} onChange={() => toggleMulti(option.key)} />
          {option.key}. {option.text}
        </label>)}
      </div> : null}
      {type === 'JUDGE' ? <div className="quiz-edit-answer"><span>正确答案</span>
        <label className="quiz-edit-check"><input type="radio" name={`judge-${question.id}`} checked={answerValue === '√'} onChange={() => setAnswerValue('√')} /> 正确</label>
        <label className="quiz-edit-check"><input type="radio" name={`judge-${question.id}`} checked={answerValue === '×'} onChange={() => setAnswerValue('×')} /> 错误</label>
      </div> : null}
      {type === 'FILL' ? <label>可接受答案（用 | 分隔）<textarea value={acceptedText} onChange={(event) => setAcceptedText(event.target.value)} /></label> : null}
      <label>解析<textarea value={explanation} onChange={(event) => setExplanation(event.target.value)} /></label>
      <div className="form-grid">
        <label>知识点<input value={knowledgePoint} onChange={(event) => setKnowledgePoint(event.target.value)} /></label>
        <label>来源卷<input value={sourcePaper} onChange={(event) => setSourcePaper(event.target.value)} /></label>
      </div>
      {message ? <Notice tone="danger">{message}</Notice> : null}
      <footer>
        <button className="secondary-button" type="button" disabled={busy} onClick={onClose}>取消</button>
        <button className="primary-button" type="button" disabled={busy || !stem.trim()} onClick={save}>{busy ? '保存中…' : '保存'}</button>
      </footer>
    </div>
  </div>;
}

function CategoryRow({ api, category, onChanged }) {
  const [name, setName] = useState(category.name);
  const [sort, setSort] = useState(category.sort);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  async function save() {
    setBusy(true); setMessage('');
    try {
      await api.put(`admin/quizzes/categories/${encodeURIComponent(category.id)}`, { name, sort: Number(sort) || 0 });
      setMessage('已保存');
      onChanged?.();
    } catch (error) {
      setMessage(error.message || '保存失败');
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (category.levelCount > 0) return;
    setBusy(true); setMessage('');
    try {
      await api.delete(`admin/quizzes/categories/${encodeURIComponent(category.id)}`);
      onChanged?.();
    } catch (error) {
      setMessage(error.message || '删除失败');
    } finally {
      setBusy(false);
    }
  }

  return <tr>
    <td><input value={name} onChange={(event) => setName(event.target.value)} /></td>
    <td>{category.levelCount}</td>
    <td><input type="number" min="0" value={sort} style={{ width: 80 }} onChange={(event) => setSort(event.target.value)} /></td>
    <td><div className="row-actions">
      <button className="text-button" type="button" disabled={busy} onClick={save}>保存</button>
      <button className="text-button danger-text" type="button" disabled={busy || category.levelCount > 0} onClick={remove}>删除</button>
    </div>{message ? <div className="muted">{message}</div> : null}</td>
  </tr>;
}

function CategoryManager({ api, packageId, categories, onChanged }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  async function add() {
    if (!name.trim()) return;
    setBusy(true); setMessage('');
    try {
      await api.post(`admin/quizzes/${encodeURIComponent(packageId)}/categories`, { name: name.trim() });
      setName('');
      onChanged?.();
    } catch (error) {
      setMessage(error.message || '添加失败');
    } finally {
      setBusy(false);
    }
  }

  return <Panel title="分类管理" actions={<span className="muted">学生端按这里的分类快速筛选</span>}>
    <div className="row-actions">
      <input value={name} placeholder="新分类名，例如：创作 / 编程" onChange={(event) => setName(event.target.value)} style={{ maxWidth: 280 }} />
      <button className="primary-button" type="button" disabled={busy || !name.trim()} onClick={add}><Icon name="plus" size={14} /> 添加分类</button>
    </div>
    {message ? <Notice tone="danger">{message}</Notice> : null}
    {categories.length ? <div className="table-wrap"><table>
      <thead><tr><th>分类名</th><th>课题数</th><th>排序</th><th>操作</th></tr></thead>
      <tbody>{categories.map((category) => <CategoryRow key={category.id} api={api} category={category} onChanged={onChanged} />)}</tbody>
    </table></div> : <Empty title="还没有分类" body="导入题库会自动按产品线建分类；也可以在这里手动添加。" />}
  </Panel>;
}

export function QuizDetailPage({ api }) {
  const { quizId } = useParams();
  const navigate = useNavigate();
  const detail = useData(() => api.get(`admin/quizzes/${encodeURIComponent(quizId)}`), [api, quizId]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(null);
  const pkg = detail.data?.package;
  const levels = detail.data?.levels || [];
  const categories = detail.data?.categories || [];
  const totalQuestions = useMemo(() => levels.reduce((total, level) => total + level.questions.length, 0), [levels]);

  async function updateLevelCategory(level, categoryId) {
    setBusy(true); setMessage('');
    try {
      await api.put(`admin/quizzes/levels/${encodeURIComponent(level.id)}`, { categoryId: categoryId || null });
      setMessage('课题分类已更新。');
      detail.refresh();
    } catch (error) {
      setMessage(error.message || '更新课题分类失败');
    } finally {
      setBusy(false);
    }
  }

  async function setStatus(action) {
    setBusy(true); setMessage('');
    try {
      await api.post(`admin/quizzes/${encodeURIComponent(quizId)}/${action}`);
      setMessage(action === 'archive' ? '已下架，学生端不再显示。' : '已重新发布。');
      detail.refresh();
    } catch (error) {
      setMessage(error.message || '操作失败');
    } finally {
      setBusy(false);
    }
  }

  if (detail.loading) return <Loading label="正在读取题库…" />;
  if (detail.error) return <ErrorState error={detail.error} onRetry={detail.refresh} />;
  if (!pkg) return <Empty title="题库不存在" body="可能已被删除。" />;

  return <>
    <PageHeader
      eyebrow="AI答题"
      title={pkg.title}
      description={pkg.description || '平台题库：所有学生账号可见。'}
      actions={<>
        <button className="secondary-button" onClick={() => navigate('/quizzes')}><Icon name="arrowLeft" size={14} /> 返回题库列表</button>
        <span className={`status ${pkg.status === 'PUBLISHED' ? 'success' : 'muted'}`}>{statusText(pkg.status)}</span>
        {pkg.status === 'PUBLISHED'
          ? <button className="secondary-button" disabled={busy} onClick={() => setStatus('archive')}>下架</button>
          : <button className="primary-button" disabled={busy} onClick={() => setStatus('publish')}>重新发布</button>}
      </>}
    />
    {message ? <Notice tone={message.includes('失败') ? 'danger' : 'info'}>{message}</Notice> : null}
    <div className="metrics">
      <MetricCard label="课题" value={pkg.levelCount} />
      <MetricCard label="题目" value={pkg.questionCount} tone="teal" />
      <MetricCard label="当前读取" value={totalQuestions} tone="orange" />
      <MetricCard label="发布时间" value={pkg.publishedAt ? formatDate(pkg.publishedAt) : '—'} tone="pink" />
    </div>
    <QuizImportPanel packageId={pkg.id} onImported={() => detail.refresh()} />
    <CategoryManager api={api} packageId={pkg.id} categories={categories} onChanged={() => detail.refresh()} />
    <Panel title="课题与题目">
      {levels.length ? levels.map((level) => <details className="quiz-level-admin" key={level.id}>
        <summary>
          <span className="quiz-level-admin__code">{level.unitCode}</span>
          <strong>{level.title}</strong>
          <span className="muted">{level.productLine || '—'} · {level.questions.length} 题 · {statusText(level.status)}</span>
        </summary>
        <div className="quiz-level-category-row">
          <span>分类</span>
          <select value={level.categoryId || ''} disabled={busy} onChange={(event) => updateLevelCategory(level, event.target.value)}>
            <option value="">未分类</option>
            {categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
          </select>
        </div>
        <div className="table-wrap"><table>
          <thead><tr><th>题型</th><th>题干</th><th>答案</th><th>解析</th><th>来源</th><th>操作</th></tr></thead>
          <tbody>{level.questions.map((question) => <tr key={question.id}>
            <td>{{ SINGLE: '单选', MULTIPLE: '多选', JUDGE: '判断', FILL: '填空' }[question.type] || question.type}</td>
            <td>{question.stem}</td>
            <td>{question.answerDisplay || '—'}</td>
            <td>{question.explanation || '—'}</td>
            <td>{question.sourcePaper || '—'}{question.knowledgePoint ? <div className="muted">{question.knowledgePoint}</div> : null}</td>
            <td><button className="text-button" type="button" onClick={() => setEditing(question)}><Icon name="pencil" size={14} /> 编辑</button></td>
          </tr>)}</tbody>
        </table></div>
      </details>) : <Empty title="还没有题目" body="导入 CSV 后这里会按课题列出全部题目。" />}
    </Panel>
    {editing ? <QuestionEditModal
      key={editing.id}
      api={api}
      question={editing}
      onClose={() => setEditing(null)}
      onSaved={() => { setMessage('题目已保存。'); detail.refresh(); }}
    /> : null}
  </>;
}
