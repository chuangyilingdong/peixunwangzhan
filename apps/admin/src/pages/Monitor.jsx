import { useEffect, useRef, useState } from 'react';
import { hasAdminPermission } from '../shared.jsx';
import './../monitor.css';

const WINDOWS = [['5m', '5 分钟'], ['15m', '15 分钟'], ['60m', '60 分钟']];
const REFRESH_MS = 5000;
const BALANCE_REFRESH_MS = 60000;
const LOW_BALANCE_YUAN = 50;
const WALLET_LABELS = { 'runninghub-global': 'RH 全球站', 'runninghub-cn': 'RH 国内站', xkwuai: 'xkwuai' };
// 对账可选的最早日期（与后端 monitor.js 的 RECONCILE_MIN_DAY 保持一致）。
const RECONCILE_MIN_DAY = '2026-09-15';

const TZ = 'Asia/Shanghai';
const SOURCE_LABELS = { ATTEMPT: '上游', USAGE: '应用', JOB: '画布任务', VIBE: 'VibeCoding' };
const sourceLabel = (source) => SOURCE_LABELS[source] || source || '—';
const severityLabel = (severity) => severity === 'critical' ? '严重' : severity === 'warning' ? '警告' : '错误';
const fmtTime = (value) => {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value).slice(11, 19) || '—';
  return date.toLocaleTimeString('zh-CN', { timeZone: TZ, hour12: false });
};
const fmtDateTime = (value) => {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { timeZone: TZ, hour12: false });
};
// 后端分钟桶是 UTC ISO；图上统一显示北京时间。
const fmtMinute = (value) => {
  if (!value) return '';
  const date = new Date(`${String(value).slice(0, 16)}:00Z`);
  if (Number.isNaN(date.getTime())) return String(value).slice(11, 16);
  return date.toLocaleTimeString('zh-CN', { timeZone: TZ, hour12: false }).slice(0, 5);
};
const fmtYuan = (fen) => `¥${(Number(fen || 0) / 100).toFixed(2)}`;
const fmtMs = (ms) => {
  if (ms === null || ms === undefined) return '—';
  const value = Number(ms);
  if (!Number.isFinite(value)) return '—';
  return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`;
};
const fmtAgo = (value) => {
  if (!value) return '—';
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return '—';
  const minutes = Math.max(0, Math.round((Date.now() - time) / 60000));
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
};
const pctText = (value) => (value === null || value === undefined ? '—' : `${value}%`);

function usePolling(fn, { intervalMs = REFRESH_MS, enabled = true, deps = [], onError } = {}) {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const errorRef = useRef(onError);
  errorRef.current = onError;
  const depKey = deps.map((item) => String(item)).join('|');
  useEffect(() => {
    if (!enabled) return undefined;
    let stopped = false;
    let timer = null;
    let controller = null;
    let delay = intervalMs;
    let busy = false;
    const tick = async () => {
      if (stopped) return;
      if (document.visibilityState === 'hidden') {
        timer = setTimeout(tick, intervalMs);
        return;
      }
      if (busy) {
        timer = setTimeout(tick, 1000);
        return;
      }
      busy = true;
      controller?.abort();
      controller = new AbortController();
      try {
        await fnRef.current(controller.signal);
        delay = intervalMs;
      } catch (error) {
        if (error?.name !== 'AbortError') {
          delay = Math.min(30000, Math.max(intervalMs, delay * 2));
          errorRef.current?.(error);
        }
      } finally {
        busy = false;
        if (!stopped) timer = setTimeout(tick, delay);
      }
    };
    tick();
    return () => { stopped = true; clearTimeout(timer); controller?.abort(); };
  }, [enabled, intervalMs, depKey]);
}

function Sparkline({ values = [], secondary = [], height = 46 }) {
  const width = 260;
  const all = [...values, ...secondary].map((item) => Number(item || 0));
  const max = Math.max(1, ...all);
  const pointsOf = (list) => list.map((value, index) => {
    const x = list.length <= 1 ? 0 : (index / (list.length - 1)) * width;
    const y = height - (Number(value || 0) / max) * (height - 8) - 4;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  return (
    <svg className="monitor-spark" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img">
      <line x1="0" y1={height - 1} x2={width} y2={height - 1} className="monitor-spark-axis" />
      {values.length > 1 ? <polyline className="monitor-spark-line" points={pointsOf(values)} /> : null}
      {secondary.length > 1 ? <polyline className="monitor-spark-line is-error" points={pointsOf(secondary)} /> : null}
    </svg>
  );
}

function Kpi({ label, value, hint, tone = 'default', children }) {
  return (
    <div className={`monitor-kpi tone-${tone}`}>
      <div className="monitor-kpi-label">{label}</div>
      <div className="monitor-kpi-value">{value}</div>
      {hint ? <div className="monitor-kpi-hint">{hint}</div> : null}
      {children}
    </div>
  );
}

function HealthDot({ level, title }) {
  return <span className={`monitor-dot is-${level}`} title={title || level} />;
}

function Detail({ label, value }) {
  return <div>
    <div className="monitor-detail-label">{label}</div>
    <div className="monitor-detail-value">{value || '—'}</div>
  </div>;
}

function errorDetailText(item) {
  return [
    `时间：${fmtDateTime(item.at)}${item.at ? `（${item.at}）` : ''}`,
    `级别：${severityLabel(item.severity)}`,
    `来源：${sourceLabel(item.source)}${item.failover ? ' · 备用' : ''}${item.recovered ? ' · 已恢复' : ''}`,
    `机构：${item.orgName || '—'}`,
    `课堂：${item.sessionTitle || '—'}`,
    `学生：${item.userName || '—'}${item.userId ? `（${item.userId}）` : ''}`,
    `错误码：${item.errorCode || 'UNKNOWN'}`,
    `模态 / 模型：${[item.modality, item.model].filter(Boolean).join(' / ') || '—'}`,
    `任务 ID：${item.jobId || '—'}`,
    `上游任务 ID：${item.taskId || '—'}`,
    `记录 ID：${item.id || '—'}`,
    '',
    '错误详情：',
    item.message || '（没有附带错误信息）',
  ].join('\n');
}

function ErrorTable({ items, empty = '窗口内没有错误', onSelect }) {
  if (!items?.length) return <div className="monitor-empty">{empty}</div>;
  return (
    <div className="monitor-table-wrap monitor-errors">
      <table>
        <thead><tr><th>时间</th><th>级别</th><th>机构 / 课堂 / 学生</th><th>来源</th><th>错误</th></tr></thead>
        <tbody>
          {items.map((item) => (
            <tr key={`${item.source}:${item.id}:${item.at}`} className={`severity-${item.severity}`}
              onClick={onSelect ? () => onSelect(item) : undefined}
              title={onSelect ? '点击查看并复制详情' : undefined}>
              <td className="monitor-nowrap">{fmtTime(item.at)}</td>
              <td><span className={`monitor-severity is-${item.severity}`}>{severityLabel(item.severity)}</span></td>
              <td>
                <div>{item.orgName || '—'}</div>
                <div className="monitor-muted">{item.sessionTitle || '—'} · {item.userName || '—'}</div>
              </td>
              <td className="monitor-nowrap">{sourceLabel(item.source)}{item.failover ? ' · 备用' : ''}{item.recovered ? ' · 已恢复' : ''}</td>
              <td>
                <div className="monitor-code">{item.errorCode || 'UNKNOWN'}</div>
                {item.message ? <div className="monitor-message" title={item.message}>{item.message}</div> : null}
                {onSelect ? <button type="button" className="monitor-link-btn"
                  onClick={(event) => { event.stopPropagation(); onSelect(item); }}>查看 / 复制详情</button> : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Monitor({ api, user }) {
  const canBilling = hasAdminPermission(user, 'ADMIN_BILLING');
  const [windowKey, setWindowKey] = useState('5m');
  const [orgId, setOrgId] = useState('');
  const [orgSearch, setOrgSearch] = useState('');
  const [paused, setPaused] = useState(false);
  const [view, setView] = useState('live');
  const [exporting, setExporting] = useState(false);
  const [dismissedAlerts, setDismissedAlerts] = useState([]);
  const [tick, setTick] = useState(0);
  const [snapshot, setSnapshot] = useState(null);
  const [snapshotError, setSnapshotError] = useState(null);
  const [updatedAt, setUpdatedAt] = useState(null);
  const [balance, setBalance] = useState(null);
  const [balanceError, setBalanceError] = useState(null);
  const [walletHistory, setWalletHistory] = useState(null);
  const [historyRange, setHistoryRange] = useState(24);
  const [models, setModels] = useState(null);
  const [modelPicks, setModelPicks] = useState({});
  const [switching, setSwitching] = useState('');
  const [qualityPick, setQualityPick] = useState('');
  const [qualitySaving, setQualitySaving] = useState(false);
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [classroom, setClassroom] = useState(null);
  const [classroomError, setClassroomError] = useState(null);
  const [selectedError, setSelectedError] = useState(null);
  const [errorCopied, setErrorCopied] = useState('');
  const copyTimer = useRef(null);

  usePolling(async (signal) => {
    const params = new URLSearchParams({ window: windowKey });
    if (orgId) params.set('orgId', orgId);
    const data = await api.get(`admin/dashboard/monitor/snapshot?${params.toString()}`, { signal, timeoutMs: 15000 });
    setSnapshot(data);
    setUpdatedAt(new Date());
    setSnapshotError(null);
  }, { intervalMs: REFRESH_MS, enabled: !paused, deps: [windowKey, orgId, paused, tick], onError: (error) => setSnapshotError(error) });

  usePolling(async (signal) => {
    if (!canBilling) return;
    const data = await api.get('admin/dashboard/monitor/balance', { signal, timeoutMs: 20000 });
    setBalance(data);
    setBalanceError(null);
  }, { intervalMs: BALANCE_REFRESH_MS, enabled: canBilling && !paused, deps: [canBilling, paused, tick], onError: (error) => setBalanceError(error) });

  // 余额趋势：服务端 5 分钟采样落库后的历史，刷新页面不丢。
  usePolling(async (signal) => {
    if (!canBilling) return;
    const data = await api.get(`admin/dashboard/monitor/balance/history?hours=${historyRange}`, { signal, timeoutMs: 15000 });
    setWalletHistory(data);
  }, { intervalMs: BALANCE_REFRESH_MS, enabled: canBilling && !paused, deps: [canBilling, paused, historyRange, tick], onError: () => {} });

  // 当前模型（各能力当前渠道/模型 + 候选 + 15 分钟健康）。
  usePolling(async (signal) => {
    if (!canBilling) return;
    const data = await api.get('admin/dashboard/monitor/models', { signal, timeoutMs: 15000 });
    setModels(data);
  }, { intervalMs: BALANCE_REFRESH_MS, enabled: canBilling && !paused, deps: [canBilling, paused, tick], onError: () => {} });

  useEffect(() => {
    if (!models?.rows) return;
    setModelPicks((current) => {
      const next = { ...current };
      for (const row of models.rows) {
        if (!next[row.key]?.channelId) next[row.key] = { channelId: row.channelId || '', model: row.model || '' };
      }
      return next;
    });
  }, [models]);

  usePolling(async (signal) => {
    if (!selectedSessionId) return;
    const data = await api.get(`admin/dashboard/monitor/classroom/${selectedSessionId}`, { signal, timeoutMs: 15000 });
    setClassroom(data);
    setClassroomError(null);
  }, { intervalMs: REFRESH_MS, enabled: Boolean(selectedSessionId) && !paused, deps: [selectedSessionId, paused, tick], onError: (error) => setClassroomError(error) });

  useEffect(() => {
    if (!selectedSessionId) { setClassroom(null); setClassroomError(null); }
  }, [selectedSessionId]);

  const openErrorDetail = (item) => { setSelectedError(item); setErrorCopied(''); };
  const closeErrorDetail = () => { setSelectedError(null); setErrorCopied(''); };

  useEffect(() => {
    if (!selectedError) return undefined;
    const onKeyDown = (event) => { if (event.key === 'Escape') closeErrorDetail(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedError]);

  useEffect(() => () => { if (copyTimer.current) window.clearTimeout(copyTimer.current); }, []);

  const copyText = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      document.body.removeChild(area);
    }
  };

  const copySelectedError = async (asJson) => {
    if (!selectedError) return;
    await copyText(asJson ? JSON.stringify(selectedError, null, 2) : errorDetailText(selectedError));
    setErrorCopied(asJson ? 'json' : 'text');
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setErrorCopied(''), 1800);
  };

  const live = snapshot?.live || {};
  const usage = snapshot?.usage || {};
  const series = snapshot?.series || [];
  const orgs = snapshot?.orgs || [];
  const sessions = snapshot?.sessions || [];
  const errors = snapshot?.errors || [];
  const errorTop = snapshot?.errorTop || [];
  const blockedReasons = snapshot?.blockedReasons || [];
  const stuck = snapshot?.stuck || [];
  const costTop = snapshot?.costTop || [];
  const channels = snapshot?.channels || [];
  const failover = snapshot?.failover || { count: 0, success: 0, byChannel: [] };
  const failoverReasons = snapshot?.failoverReasons || [];
  const studentCostTop = snapshot?.studentCostTop || [];
  const wallets = balance?.wallets?.sources || [];
  const walletTotalCny = wallets.some((item) => item.ok && item.cny !== null && item.cny !== undefined)
    ? wallets.reduce((sum, item) => sum + (item.ok && item.cny !== null && item.cny !== undefined ? Number(item.cny) : 0), 0)
    : null;
  const walletFailed = wallets.filter((item) => !item.ok).length;
  // 总余额按人民币口径比较（RH 全球 ×7.2、xkwuai 1:1），不再拿美元阈值套。
  const lowBalanceThreshold = snapshot?.thresholds?.balanceLow ?? LOW_BALANCE_YUAN;
  const lowBalance = walletTotalCny !== null && walletTotalCny < lowBalanceThreshold;
  // 渠道错误率剔除「内容安全审查」拦截：那是学生内容问题，不是渠道故障。
  // 另外样本太小时（<3 笔失败）不报错误率，避免 1/1=100% 把整页打成「需要处理」。
  const errorRate = usage.providerErrorRate ?? usage.errorRate;
  const providerFailed = usage.providerFailed ?? usage.failed ?? 0;
  const errorRateCritical = errorRate !== null && errorRate !== undefined && errorRate >= 20 && providerFailed >= 3;
  const errorRateWarn = errorRate !== null && errorRate !== undefined && errorRate >= 5 && providerFailed >= 3;
  const status = lowBalance || errorRateCritical ? 'critical'
    : errorRateWarn || providerFailed > 0 ? 'degraded' : 'ok';
  const statusText = status === 'critical' ? '需要处理' : status === 'degraded' ? '有异常' : '正常';

  // 页面内告警：不推飞书，直接列在页头下面（用户口径 2026-11-04）。
  const alerts = [];
  if (walletFailed) alerts.push({ key: 'wallet', level: 'warning', text: `${walletFailed} 家供应商余额读取失败（不计入总余额）` });
  if (walletTotalCny !== null && walletTotalCny < lowBalanceThreshold) {
    alerts.push({ key: 'low', level: 'danger', text: `总余额 ¥${walletTotalCny.toFixed(2)} 低于 ¥${lowBalanceThreshold}` });
  }
  if (errorRateCritical) {
    alerts.push({ key: 'error', level: 'danger', text: `渠道错误率 ${errorRate}%（${providerFailed}/${(usage.success || 0) + providerFailed}，${windowKey}）` });
  } else if (errorRateWarn) {
    alerts.push({ key: 'error', level: 'warning', text: `渠道错误率 ${errorRate}%（${providerFailed}/${(usage.success || 0) + providerFailed}，${windowKey}）` });
  }
  if ((usage.contentSafetyFailed || 0) > 0) {
    alerts.push({ key: 'content', level: 'warning', text: `内容安全拦截 ${usage.contentSafetyFailed} 笔（不是渠道故障，未计入错误率）` });
  }
  if (canBilling && (usage.unknownCostCallsSince || 0) > 0) {
    alerts.push({ key: 'unknown', level: 'warning', text: `配价后未知成本 ${usage.unknownCostCallsSince} 笔（占成功 ${usage.unknownCostRateSince ?? '—'}%，成本覆盖 ${usage.costCoverageRate ?? '—'}%）` });
  }
  if (stuck.length > 0) {
    alerts.push({ key: 'stuck', level: 'warning', text: `卡住任务 ${stuck.length} 个（超过 15 分钟未完成）` });
  }
  if (snapshot?.queue && snapshot.queue.ok === false && snapshot.queue.error) {
    alerts.push({ key: 'queue', level: 'warning', text: `RH 队列读取失败：${String(snapshot.queue.error).slice(0, 60)}` });
  }
  for (const alert of alerts) alert.id = `${alert.key}:${alert.text}`;
  const visibleAlerts = alerts.filter((alert) => !dismissedAlerts.includes(alert.id));

  const callsSeries = series.map((item) => item.calls);
  const failedSeries = series.map((item) => item.failed);
  const costSeries = series.map((item) => item.costFen || 0);
  const balancePoints = (walletHistory?.total || [])
    .filter((item) => item.cny !== null && item.cny !== undefined && item.at);
  const balanceSeries = balancePoints.map((item) => Number(item.cny));
  // 日耗 = 窗口内首尾余额差 / 天数；有充值时为负，不硬算 runway。
  const balanceSpanMs = balancePoints.length > 1
    ? Date.parse(balancePoints[balancePoints.length - 1].at) - Date.parse(balancePoints[0].at)
    : 0;
  const burnPerDay = balanceSpanMs > 0
    ? ((Number(balancePoints[0].cny) - Number(balancePoints[balancePoints.length - 1].cny)) / balanceSpanMs) * 86400_000
    : null;
  const runwayDays = burnPerDay > 0 ? Number(balancePoints[balancePoints.length - 1].cny) / burnPerDay : null;
  const orgKeyword = orgSearch.trim().toLowerCase();
  // 有进行中课堂的机构排最前（绿点优先），同组内按名称排。
  const sortedOrgs = [...orgs].sort((left, right) => {
    const activeDiff = (Number(right.activeSessions) > 0 ? 1 : 0) - (Number(left.activeSessions) > 0 ? 1 : 0);
    if (activeDiff) return activeDiff;
    return String(left.name || '').localeCompare(String(right.name || ''), 'zh-CN');
  });
  const filteredOrgs = orgKeyword
    ? sortedOrgs.filter((org) => String(org.name || '').toLowerCase().includes(orgKeyword))
    : sortedOrgs;

  const refreshNow = () => setTick((value) => value + 1);

  const exportCsv = async () => {
    if (!canBilling || exporting) return;
    setExporting(true);
    try {
      const params = new URLSearchParams({ hours: '24' });
      if (orgId) params.set('orgId', orgId);
      const data = await api.get(`admin/dashboard/monitor/export?${params.toString()}`, { timeoutMs: 30000 });
      const header = ['时间', '机构', '课堂', '学生', '模态', '渠道', '模型', '状态', '成本来源', '上游成本(分)', '错误码', '任务ID'];
      const escape = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
      const lines = [header.join(',')];
      for (const row of data?.rows || []) {
        lines.push([
          row.createdAt, row.orgName, row.sessionTitle, row.userName, row.modality,
          row.channelId, row.model, row.status, row.costSource,
          row.costFen === null || row.costFen === undefined ? '' : row.costFen,
          row.errorCode, row.taskId,
        ].map(escape).join(','));
      }
      const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `monitor-attempts-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } finally {
      setExporting(false);
    }
  };

  useEffect(() => {
    if (models?.imageQuality) setQualityPick((current) => current || models.imageQuality);
  }, [models?.imageQuality]);

  const saveImageQuality = async () => {
    if (!qualityPick || qualityPick === models?.imageQuality) return;
    setQualitySaving(true);
    try {
      await api.post('admin/dashboard/monitor/models/image-quality', { quality: qualityPick });
      const data = await api.get('admin/dashboard/monitor/models', { timeoutMs: 15000 });
      setModels(data);
      setQualityPick(data?.imageQuality || qualityPick);
    } catch (error) {
      window.alert(error?.message || '调整失败');
      setQualityPick(models?.imageQuality || 'low');
    } finally {
      setQualitySaving(false);
    }
  };

  const switchModel = async (row, override = null) => {
    const pick = override || modelPicks[row.key] || { channelId: row.channelId, model: row.model };
    if (!pick?.channelId) return;
    const option = row.options.find((item) => item.channelId === pick.channelId && item.model === pick.model);
    if (!window.confirm(`把「${row.label}」切到 ${option?.channelName || pick.channelId} · ${pick.model || '渠道默认模型'}？\n切换会立即影响学生端调用。`)) return;
    setSwitching(row.key);
    try {
      await api.post('admin/dashboard/monitor/models/switch', { key: row.key, channelId: pick.channelId, model: pick.model });
      const data = await api.get('admin/dashboard/monitor/models', { timeoutMs: 15000 });
      setModels(data);
      setModelPicks((current) => ({ ...current, [row.key]: { channelId: pick.channelId, model: pick.model } }));
    } catch (error) {
      window.alert(error?.message || '切换失败');
    } finally {
      setSwitching('');
    }
  };

  return (
    <div className={`monitor-page monitor-status-${status}`}>
      <header className="monitor-head">
        <div>
          <div className="monitor-eyebrow">平台控制台 / 实时监控</div>
          <h1>实时监控 <span className={`monitor-status is-${status}`}>{statusText}</span></h1>
          <div className="monitor-sub">每 5 秒刷新 · 快照构建 {snapshot?.buildMs ?? '—'}ms · 最后更新 {updatedAt ? fmtTime(updatedAt) : '—'} · 时间口径 北京时间</div>
        </div>
        <div className="monitor-controls">
          <label>统计窗口
            <select value={windowKey} onChange={(event) => setWindowKey(event.target.value)}>
              {WINDOWS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <span className="monitor-control-note">只影响调用/成本/错误/渠道健康；钱包、活跃课堂、模型健康是实时或固定口径</span>
          <button type="button" className="monitor-btn" onClick={() => setPaused((value) => !value)}>{paused ? '继续' : '暂停'}</button>
          <button type="button" className="monitor-btn" onClick={refreshNow}>刷新</button>
          {canBilling ? <button type="button" className="monitor-btn" onClick={exportCsv} disabled={exporting} title="导出最近 24 小时调用明细（当前机构筛选生效）">{exporting ? '导出中…' : '导出 CSV'}</button> : null}
        </div>
      </header>

      <div className="monitor-tabs">
        <button type="button" className={view === 'live' ? 'is-active' : ''} onClick={() => setView('live')}>实时监控</button>
        {canBilling ? <button type="button" className={view === 'reconcile' ? 'is-active' : ''} onClick={() => setView('reconcile')}>对账</button> : null}
      </div>

      {view === 'reconcile' ? <ReconcileView api={api} /> : <>
      {snapshotError ? <div className="monitor-banner is-danger">监控数据读取失败：{snapshotError.message || '未知错误'}（显示上一次数据）</div> : null}

      {visibleAlerts.length ? <div className="monitor-alerts">
        {visibleAlerts.map((alert) => (
          <div key={alert.id} className={`monitor-banner is-${alert.level}`}>
            <span>{alert.text}</span>
            <button type="button" className="monitor-banner-close" aria-label="关闭"
              onClick={() => setDismissedAlerts((current) => [...current, alert.id])}>×</button>
          </div>
        ))}
      </div> : null}

      <div className="monitor-kpis">
        <Kpi label="总余额 · 三家供应商" tone={lowBalance ? 'danger' : 'teal'}
          value={canBilling ? (walletTotalCny !== null ? `¥${walletTotalCny.toFixed(2)}` : (balanceError ? '不可用' : '读取中…')) : '无权限'}
          hint={canBilling ? (walletFailed ? `${walletFailed} 家读取失败` : undefined) : '需要「AI 能力与价格」权限'}>
          {canBilling ? (
            <>
              <div className="monitor-wallet-lines">
                {wallets.length ? wallets.map((item) => (
                  <div key={item.id} className="monitor-wallet-line">
                    <span>{WALLET_LABELS[item.id] || item.name}</span>
                    <b>{item.ok && item.cny !== null && item.cny !== undefined
                      ? (item.currency === 'USD' && item.amount !== null && item.amount !== undefined
                        ? `$${Number(item.amount).toFixed(2)} ≈ ¥${Number(item.cny).toFixed(2)}`
                        : `¥${Number(item.cny).toFixed(2)}`)
                      : (item.error || '不可用')}</b>
                  </div>
                )) : <div className="monitor-wallet-line"><span>读取中…</span></div>}
              </div>
              <div className="monitor-kpi-foot">
                RH 全球 ×{Number(balance?.wallets?.fx?.usdCny ?? 6.71749).toFixed(3)}（固定汇率） · xkwuai 1:1 · 更新 {fmtTime(balance?.fetchedAt)}
              </div>
            </>
          ) : null}
        </Kpi>
        <Kpi label="活跃课堂" value={live.activeSessions ?? 0} hint={`在线学生 ${live.activeStudents ?? 0}`} />
        <Kpi label="运行中任务" value={(live.runningAttempts ?? 0) + (live.vibecodingRunning ?? 0)}
          hint={`画布排队 ${live.queuedJobs ?? 0} · 运行 ${live.runningJobs ?? 0} · VibeCoding ${live.vibecodingRunning ?? 0}${snapshot?.queue?.ok ? ` · RH 队列 ${snapshot.queue.queued}/${snapshot.queue.running}` : ''}`} />
        <Kpi label={`${windowKey} 调用`} value={usage.calls ?? 0} hint={`成功 ${usage.success ?? 0} · 失败 ${usage.failed ?? 0} · 拦截 ${usage.blocked ?? 0}`} />
        <Kpi label="错误率" tone={(errorRate || 0) >= 20 ? 'danger' : (errorRate || 0) >= 5 ? 'warning' : 'default'}
          value={pctText(errorRate)} hint={canBilling ? `${windowKey} · 已知成本 ${fmtYuan(usage.knownCostFen)} · 配价后未知 ${usage.unknownCostCallsSince ?? 0} 笔（覆盖 ${usage.costCoverageRate ?? '—'}%）` : `${windowKey} · 按上游尝试计算`} />
      </div>

      {canBilling ? (
        <section className="monitor-card monitor-models">
          <div className="monitor-card-title">当前模型 <span>手动切换 · 15 分钟健康 · 有异常时给建议</span></div>
          <div className="monitor-table-wrap">
            <table>
              <thead><tr><th>能力</th><th>当前渠道 / 模型</th><th>15 分钟</th><th>切换</th></tr></thead>
              <tbody>
                {(models?.rows || []).map((row) => {
                  const pick = modelPicks[row.key] || { channelId: row.channelId || '', model: row.model || '' };
                  const pickedValue = `${pick.channelId}|${pick.model}`;
                  const unchanged = pick.channelId === row.channelId && pick.model === row.model;
                  return (
                    <tr key={row.key}>
                      <td><strong>{row.label}</strong></td>
                      <td>{row.channelName}<div className="monitor-muted">{row.model || '—'}</div></td>
                      <td>{row.calls} 次 · 失败 {row.failed}{row.contentSafetyFailed ? ` · 内容安全 ${row.contentSafetyFailed}` : ''}{row.errorRate !== null && row.errorRate !== undefined ? ` · ${row.errorRate}%` : ''}</td>
                      <td>
                        {row.options.length ? (
                          <div className="monitor-model-actions">
                            <select value={pickedValue} onChange={(event) => {
                              const separator = event.target.value.indexOf('|');
                              const channelId = event.target.value.slice(0, separator);
                              const model = event.target.value.slice(separator + 1);
                              setModelPicks((current) => ({ ...current, [row.key]: { channelId, model } }));
                            }}>
                              {row.options.map((option) => (
                                <option key={`${option.channelId}|${option.model}`} value={`${option.channelId}|${option.model}`}>
                                  {option.channelName} · {option.model}
                                </option>
                              ))}
                            </select>
                            <button type="button" className="monitor-btn" disabled={unchanged || switching === row.key}
                              onClick={() => switchModel(row)}>{switching === row.key ? '切换中…' : '切换'}</button>
                            {row.recommendation ? (
                              <button type="button" className="monitor-link-btn" onClick={() => switchModel(row, row.recommendation)}>
                                建议切到 {row.recommendation.channelName}
                              </button>
                            ) : null}
                          </div>
                        ) : <span className="monitor-muted">没有可用渠道</span>}
                      </td>
                    </tr>
                  );
                })}
                {!models ? <tr><td colSpan={4} className="monitor-empty">读取中…</td></tr> : null}
              </tbody>
            </table>
          </div>
          <div className="monitor-quality">
            <strong>官方图质量</strong>
            <select value={qualityPick || models?.imageQuality || 'low'} onChange={(event) => setQualityPick(event.target.value)}>
              {(models?.imageQualityOptions || [{ value: 'low', label: 'low' }]).map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label} · 文生 {option.t2iFen === null ? '—' : `¥${(option.t2iFen / 100).toFixed(2)}/张`}
                  {option.i2iFen === null ? '' : ` · 图生 ¥${(option.i2iFen / 100).toFixed(2)}/张`}
                  {option.t2iSeconds === null ? '' : ` · 约 ${option.t2iSeconds}s`}
                </option>
              ))}
            </select>
            <button type="button" className="monitor-btn" disabled={qualitySaving || !qualityPick || qualityPick === models?.imageQuality}
              onClick={saveImageQuality}>{qualitySaving ? '保存中…' : '保存'}</button>
            <span className="monitor-muted">只对 gpt-image-2 官方（g-2-official）生效，文生/图生共用；改完立即影响新任务</span>
          </div>
        </section>
      ) : null}

      <div className="monitor-charts">
        <div className="monitor-card">
          <div className="monitor-card-title">调用 / 分钟 <span>近 {windowKey} · 绿=总调用 · 红=失败</span></div>
          <Sparkline values={callsSeries} secondary={failedSeries} />
        </div>
        <div className="monitor-card">
          <div className="monitor-card-title">失败 / 分钟 <span>近 {windowKey}</span></div>
          <Sparkline values={failedSeries} />
        </div>
        {canBilling ? <div className="monitor-card">
          <div className="monitor-card-title">成本 / 分钟 <span>近 {windowKey} · 已知上游成本</span></div>
          <Sparkline values={costSeries} />
        </div> : null}
        {canBilling ? <div className="monitor-card">
          <div className="monitor-card-title">余额趋势
            <span>
              <select className="monitor-select-mini" value={historyRange} onChange={(event) => setHistoryRange(Number(event.target.value))}>
                <option value={6}>近 6 小时</option>
                <option value={24}>近 24 小时</option>
                <option value={168}>近 7 天</option>
              </select>
              {walletHistory?.bucketMinutes ? ` · ${walletHistory.bucketMinutes} 分钟采样` : ''}
            </span>
          </div>
          <Sparkline values={balanceSeries} />
          <div className="monitor-muted">
            {burnPerDay === null ? '余额样本不足，暂时算不出日耗'
              : burnPerDay <= 0 ? `近 ${historyRange} 小时没有净消耗（或刚充值）`
                : `日耗约 ¥${burnPerDay.toFixed(2)} · 按当前余额预计可用 ${runwayDays.toFixed(1)} 天`}
          </div>
        </div> : null}
      </div>

      <div className="monitor-grid">
        <section className="monitor-card">
          <div className="monitor-card-title">机构 · {windowKey} 用量
            <span className="monitor-org-tools">
              {orgId
                ? <button type="button" className="monitor-link-btn" onClick={() => { setOrgId(''); setSelectedSessionId(''); }}>← 全部机构</button>
                : <input className="monitor-search" placeholder="搜索机构" value={orgSearch} onChange={(event) => setOrgSearch(event.target.value)} />}
              <em>{orgs.length} 家</em>
            </span>
          </div>
          <div className="monitor-table-wrap">
            <table>
              <thead><tr><th>机构</th><th>老师</th><th>学生</th><th>课堂</th><th>调用</th>{canBilling ? <th>成本</th> : null}<th>错误</th><th /></tr></thead>
              <tbody>
                {filteredOrgs.map((org) => {
                  const hasActive = Number(org.activeSessions) > 0;
                  return <tr key={org.id} className={org.id === orgId ? 'is-selected' : undefined} onClick={() => { setOrgId(org.id); setSelectedSessionId(''); }}>
                    <td><strong>{org.name}</strong><div className="monitor-muted">{org.status}</div></td>
                    <td>{org.teachers}</td>
                    <td>{org.students}</td>
                    <td>{org.activeSessions}</td>
                    <td>{org.calls}</td>
                    {canBilling ? <td>{fmtYuan(org.knownCostFen)}</td> : null}
                    <td>{org.failed}</td>
                    <td><HealthDot level={hasActive ? 'ok' : 'off'} title={hasActive ? `进行中课堂 ${org.activeSessions} 场` : '没有进行中的课堂'} /></td>
                  </tr>;
                })}
                {!filteredOrgs.length ? <tr><td colSpan={canBilling ? 8 : 7} className="monitor-empty">{orgs.length ? '没有匹配的机构' : '没有机构'}</td></tr> : null}
              </tbody>
            </table>
          </div>
        </section>

        <section className="monitor-card">
          <div className="monitor-card-title">活跃课堂 · {windowKey} 用量
            <span>
              {sessions.length} 场
              {live.staleActiveSessions ? ` · 另有 ${live.staleActiveSessions} 场未结束但 90 分钟无活动` : ''}
              {orgId ? <button type="button" className="monitor-link-btn" onClick={() => { setOrgId(''); setSelectedSessionId(''); }}>查看全部机构</button> : null}
            </span>
          </div>
          <div className="monitor-table-wrap">
            <table>
              <thead><tr><th>课堂</th><th>老师</th><th>名单 / 在线</th><th>调用</th>{canBilling ? <th>成本</th> : null}<th>错误</th></tr></thead>
              <tbody>
                {sessions.map((session) => (
                  <tr key={session.id} className={session.id === selectedSessionId ? 'is-selected' : undefined} onClick={() => setSelectedSessionId(session.id)}>
                    <td><strong>{session.title}</strong><div className="monitor-muted">{session.orgName || '—'} · {session.lessonTitle || '—'}</div></td>
                    <td>{session.teacherName || '—'}</td>
                    <td>{session.roster} / {session.activeStudents}</td>
                    <td>{session.calls}</td>
                    {canBilling ? <td>{fmtYuan(session.knownCostFen)}</td> : null}
                    <td>{session.failed}</td>
                  </tr>
                ))}
                {!sessions.length ? <tr><td colSpan={canBilling ? 6 : 5} className="monitor-empty">当前没有进行中的课堂</td></tr> : null}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      <div className="monitor-grid">
        <section className="monitor-card">
          <div className="monitor-card-title">卡住任务 <span>超过 15 分钟 · 最多 20 条</span></div>
          <div className="monitor-table-wrap">
            <table>
              <thead><tr><th>类型</th><th>模态 / 模型</th><th>渠道</th><th>已等</th><th>开始于</th></tr></thead>
              <tbody>
                {stuck.map((item) => (
                  <tr key={`${item.kind}:${item.id}`}>
                    <td><strong>{item.kind === 'VIBE' ? 'VibeCoding' : item.kind === 'JOB' ? '画布任务' : '上游调用'}</strong><div className="monitor-muted">{item.status}</div></td>
                    <td>{item.modality || '—'}<div className="monitor-muted">{item.model || '—'}</div></td>
                    <td>{item.channelName || item.channelId || '—'}</td>
                    <td>{item.ageMinutes === null ? '—' : `${item.ageMinutes} 分钟`}</td>
                    <td>{fmtTime(item.createdAt)}</td>
                  </tr>
                ))}
                {!stuck.length ? <tr><td colSpan={5} className="monitor-empty">没有卡住的任务</td></tr> : null}
              </tbody>
            </table>
          </div>
        </section>

        {canBilling ? <section className="monitor-card">
          <div className="monitor-card-title">成本 Top <span>{windowKey} · 已知上游成本</span></div>
          <div className="monitor-table-wrap">
            <table>
              <thead><tr><th>渠道</th><th>模型</th><th>调用</th><th>已知成本</th><th>未知</th></tr></thead>
              <tbody>
                {costTop.map((item, index) => (
                  <tr key={`${item.channelId || 'none'}:${item.model || ''}:${item.modality || ''}:${index}`}>
                    <td><strong>{item.channelName || item.channelId || '—'}</strong><div className="monitor-muted">{item.modality || '—'}</div></td>
                    <td>{item.model || '—'}</td>
                    <td>{item.calls}<div className="monitor-muted">成功 {item.success}</div></td>
                    <td>{fmtYuan(item.knownCostFen)}</td>
                    <td>{item.unknownCalls}</td>
                  </tr>
                ))}
                {!costTop.length ? <tr><td colSpan={5} className="monitor-empty">窗口内没有调用</td></tr> : null}
              </tbody>
            </table>
          </div>
        </section> : null}
      </div>

      <div className="monitor-grid monitor-grid-errors">
        <section className="monitor-card">
          <div className="monitor-card-title">渠道健康 <span>{windowKey} · 主备切换 {failover.count} 次（成功 {failover.success}）</span></div>
          <div className="monitor-table-wrap">
            <table>
              <thead><tr><th>渠道</th><th>调用</th><th>失败</th><th>错误率</th><th>P50 / P95</th><th>最近成功</th><th>主备切换</th></tr></thead>
              <tbody>
                {channels.map((item) => (
                  <tr key={item.channelId || 'none'} title={item.channelId || ''}>
                    <td><strong>{item.channelName}</strong><div className="monitor-muted">{item.channelId || '—'}</div></td>
                    <td>{item.calls}<div className="monitor-muted">成功 {item.success}</div></td>
                    <td>{item.failed}<div className="monitor-muted">认证 {item.authFailed} · 限流 {item.rateLimited} · 超时 {item.timeout} · HTTP {item.httpError} · 其他 {item.otherError}</div></td>
                    <td>{pctText(item.errorRate)}</td>
                    <td>{fmtMs(item.p50Ms)} / {fmtMs(item.p95Ms)}</td>
                    <td>{fmtAgo(item.lastSuccessAt)}</td>
                    <td>{item.failovers ? `${item.failovers} 次` : '—'}<div className="monitor-muted">{item.failovers ? `成功 ${item.failoverSuccess}` : ''}</div></td>
                  </tr>
                ))}
                {!channels.length ? <tr><td colSpan={7} className="monitor-empty">窗口内没有调用</td></tr> : null}
              </tbody>
            </table>
          </div>
          {failoverReasons.length ? <div className="monitor-muted monitor-failover-reasons">
            切换原因：{failoverReasons.slice(0, 6).map((item, index) => <span key={`${item.fromChannelId}:${item.toChannelId}:${item.errorCode}`}>
              {index ? ' · ' : ''}{item.fromChannelName} → {item.toChannelName} {item.errorCode} ×{item.count}
            </span>)}
          </div> : null}
        </section>

        {canBilling ? <section className="monitor-card">
          <div className="monitor-card-title">学生成本 Top <span>{windowKey} · 已知上游成本</span></div>
          <div className="monitor-table-wrap">
            <table>
              <thead><tr><th>学生</th><th>调用 / 未知</th><th>成本</th></tr></thead>
              <tbody>
                {studentCostTop.map((item) => (
                  <tr key={item.userId || item.name}>
                    <td><strong>{item.name}</strong></td>
                    <td>{item.calls}<div className="monitor-muted">未知 {item.unknownCalls}</div></td>
                    <td>{fmtYuan(item.knownCostFen)}</td>
                  </tr>
                ))}
                {!studentCostTop.length ? <tr><td colSpan={3} className="monitor-empty">窗口内没有学生调用</td></tr> : null}
              </tbody>
            </table>
          </div>
        </section> : null}
      </div>

      <div className="monitor-grid monitor-grid-errors">
        <section className="monitor-card">
          <div className="monitor-card-title">错误流 <span>最近 {windowKey} · 四源合并</span></div>
          <ErrorTable items={errors} onSelect={openErrorDetail} />
        </section>
        <section className="monitor-card">
          <div className="monitor-card-title">错误 Top <span>按错误码</span></div>
          {errorTop.length ? <div className="monitor-top">
            {errorTop.map((item) => <div key={item.errorCode} className="monitor-top-row">
              <span className={`monitor-dot is-${item.severity === 'critical' ? 'crit' : item.severity === 'warning' ? 'warn' : 'error'}`} />
              <span className="monitor-code">{item.errorCode}</span>
              <span className="monitor-top-count">{item.count}</span>
              <span className="monitor-muted">{fmtTime(item.lastAt)}</span>
            </div>)}
          </div> : <div className="monitor-empty">没有错误</div>}
          {blockedReasons.length ? <>
            <div className="monitor-card-title top-gap">拦截原因 <span>{windowKey}</span></div>
            <div className="monitor-top">
              {blockedReasons.map((item) => <div key={item.code} className="monitor-top-row">
                <span className="monitor-dot is-warn" />
                <span className="monitor-code">{item.code}</span>
                <span className="monitor-top-count">{item.count}</span>
                <span />
              </div>)}
            </div>
          </> : null}
        </section>
      </div>

      <AlertHistory api={api} />

      {selectedSessionId ? <>
        <div className="monitor-drawer-backdrop" onClick={() => setSelectedSessionId('')} />
        <aside className="monitor-drawer">
          <header>
            <div>
              <div className="monitor-eyebrow">课堂下钻</div>
              <h2>{classroom?.session?.title || '读取中…'}</h2>
              <div className="monitor-sub">{classroom?.session?.orgName || ''} · {classroom?.session?.teacherName || ''} · {classroom?.session?.lessonTitle || ''}</div>
            </div>
            <button type="button" className="monitor-btn" onClick={() => setSelectedSessionId('')}>关闭</button>
          </header>
          {classroomError ? <div className="monitor-banner is-danger">{classroomError.message}</div> : null}
          {classroom ? <>
            <div className="monitor-kpis monitor-kpis-small">
              <Kpi label="名单 / 在线" value={`${classroom.students.length} / ${classroom.students.filter((item) => item.rosterStatus === 'ACTIVE').length}`} />
              <Kpi label="调用" value={classroom.totals.calls} hint={`成功 ${classroom.totals.success} · 失败 ${classroom.totals.failed}`} />
              <Kpi label="已知成本" value={fmtYuan(classroom.totals.knownCostFen)} hint={`未知 ${classroom.totals.unknownCostCalls} 笔`} />
            </div>
            <div className="monitor-table-wrap">
              <table>
                <thead><tr><th>学生</th><th>状态</th><th>调用</th><th>成功 / 失败</th><th>成本</th><th>未知</th><th>最后活动</th></tr></thead>
                <tbody>
                  {classroom.students.map((student) => <tr key={student.userId}>
                    <td><strong>{student.name}</strong><div className="monitor-muted">{student.login || ''}</div></td>
                    <td>{student.rosterStatus === 'ACTIVE' ? '在线' : student.rosterStatus}</td>
                    <td>{student.calls}</td>
                    <td>{student.success} / {student.failed}</td>
                    <td>{fmtYuan(student.knownCostFen)}</td>
                    <td>{student.unknownCostCalls}</td>
                    <td>{fmtTime(student.lastAt)}</td>
                  </tr>)}
                  {!classroom.students.length ? <tr><td colSpan={7} className="monitor-empty">名单为空</td></tr> : null}
                </tbody>
              </table>
            </div>
            <div className="monitor-card-title top-gap">这堂课最近的错误</div>
            <ErrorTable items={classroom.errors} empty="这堂课没有错误" onSelect={openErrorDetail} />
          </> : null}
        </aside>
      </> : null}
      {selectedError ? <>
        <div className="monitor-modal-backdrop" onClick={closeErrorDetail} />
        <div className="monitor-modal" role="dialog" aria-modal="true" aria-label="错误详情">
          <header>
            <div>
              <div className="monitor-eyebrow">错误详情</div>
              <h2>{selectedError.errorCode || 'UNKNOWN'}</h2>
              <div className="monitor-sub">{fmtDateTime(selectedError.at)} · {sourceLabel(selectedError.source)}</div>
            </div>
            <button type="button" className="monitor-btn" onClick={closeErrorDetail}>关闭</button>
          </header>
          <div className="monitor-detail-grid">
            <Detail label="时间" value={fmtDateTime(selectedError.at)} />
            <Detail label="级别" value={severityLabel(selectedError.severity)} />
            <Detail label="来源" value={`${sourceLabel(selectedError.source)}${selectedError.failover ? ' · 备用' : ''}${selectedError.recovered ? ' · 已恢复' : ''}`} />
            <Detail label="机构" value={selectedError.orgName} />
            <Detail label="课堂" value={selectedError.sessionTitle} />
            <Detail label="学生" value={selectedError.userName} />
            <Detail label="错误码" value={selectedError.errorCode || 'UNKNOWN'} />
            <Detail label="模态 / 模型" value={[selectedError.modality, selectedError.model].filter(Boolean).join(' / ')} />
            <Detail label="任务 ID" value={selectedError.jobId} />
            <Detail label="上游任务 ID" value={selectedError.taskId} />
            <Detail label="尝试" value={`第 ${selectedError.attempt || 1} 次${selectedError.jobStatus ? ` · 任务状态 ${selectedError.jobStatus}` : ''}`} />
            <Detail label="记录 ID" value={selectedError.id} />
          </div>
          <div className="monitor-card-title top-gap">完整错误信息 <span>可选中复制，或点下方按钮</span></div>
          <pre className="monitor-detail-pre">{selectedError.message || '（没有附带错误信息）'}</pre>
          <div className="monitor-detail-actions">
            <button type="button" className="monitor-btn" onClick={() => copySelectedError(false)}>{errorCopied === 'text' ? '已复制' : '复制详情'}</button>
            <button type="button" className="monitor-btn" onClick={() => copySelectedError(true)}>{errorCopied === 'json' ? '已复制 JSON' : '复制 JSON'}</button>
          </div>
        </div>
      </> : null}
      </>}
    </div>
  );
}

function ReconcileTable({ title, rows, columns, empty = '这一天没有数据' }) {
  return <section className="monitor-card">
    <div className="monitor-card-title">{title}</div>
    <div className="monitor-table-wrap"><table>
      <thead><tr>{columns.map((column) => <th key={column.key}>{column.label}</th>)}</tr></thead>
      <tbody>
        {rows.map((row, index) => <tr key={row.id || row.sessionId || row.userId || row.orgId || `${row.model}:${index}`}>
          {columns.map((column) => <td key={column.key}>{column.render ? column.render(row) : row[column.key]}</td>)}
        </tr>)}
        {!rows.length ? <tr><td colSpan={columns.length} className="monitor-empty">{empty}</td></tr> : null}
      </tbody>
    </table></div>
  </section>;
}

function ReconcileView({ api }) {
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const [day, setDay] = useState(today);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [xkwuai, setXkwuai] = useState(null);
  const [xkwuaiLoading, setXkwuaiLoading] = useState(false);
  const [xkwuaiError, setXkwuaiError] = useState(null);

  const load = async (target) => {
    setLoading(true); setError(null);
    try {
      setData(await api.get(`admin/dashboard/monitor/reconcile?day=${encodeURIComponent(target)}`, { timeoutMs: 20000 }));
    } catch (requestError) {
      setError(requestError);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(day); setXkwuai(null); setXkwuaiError(null); }, [day]);
  const loadXkwuai = async () => {
    setXkwuaiLoading(true); setXkwuaiError(null);
    try { setXkwuai(await api.get(`admin/dashboard/monitor/reconcile/xkwuai?day=${encodeURIComponent(day)}`, { timeoutMs: 30000 })); }
    catch (requestError) { setXkwuaiError(requestError); }
    finally { setXkwuaiLoading(false); }
  };

  const [year, month, date] = day.split('-').map(Number);
  // 可选范围：下界（最早有数据的日期）→ 今天；未来日期没有数据，禁选。
  const rangeMin = String(data?.range?.minDay || RECONCILE_MIN_DAY);
  const rangeMax = String(data?.range?.maxDay || today);
  const [minYear, minMonth, minDate] = rangeMin.split('-').map(Number);
  const [maxYear, maxMonth, maxDate] = rangeMax.split('-').map(Number);
  const years = Array.from({ length: Math.max(0, maxYear - minYear) + 1 }, (_, index) => minYear + index);
  const months = year === minYear && year === maxYear
    ? Array.from({ length: maxMonth - minMonth + 1 }, (_, index) => minMonth + index)
    : year === minYear
      ? Array.from({ length: 12 - minMonth + 1 }, (_, index) => minMonth + index)
      : year === maxYear
        ? Array.from({ length: maxMonth }, (_, index) => index + 1)
        : Array.from({ length: 12 }, (_, index) => index + 1);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const firstDay = year === minYear && month === minMonth ? minDate : 1;
  const lastDay = year === maxYear && month === maxMonth ? maxDate : daysInMonth;
  const days = Array.from({ length: Math.max(0, lastDay - firstDay) + 1 }, (_, index) => firstDay + index);
  const changeDayPart = (part, raw) => {
    let y = year; let m = month; let d = date;
    if (part === 'year') {
      y = Number(raw);
      // 换年时把月收进目标年份的可选月份（比如下界是 9 月，切到 2026 年时不能停在上个月）。
      const minMonthOfYear = y === minYear ? minMonth : 1;
      const maxMonthOfYear = y === maxYear ? maxMonth : 12;
      m = Math.min(Math.max(m, minMonthOfYear), maxMonthOfYear);
    }
    if (part === 'month') m = Number(raw);
    if (part === 'day') d = Number(raw);
    // 换月/换年时先把日收进目标月份，避免 1/31 → 2 月溢出成 3/3。
    if (part === 'year' || part === 'month') d = Math.min(d, new Date(Date.UTC(y, m, 0)).getUTCDate());
    // 再夹到可选范围 [下界, 今天]。
    const minimum = Date.UTC(minYear, minMonth - 1, minDate);
    const maximum = Date.UTC(maxYear, maxMonth - 1, maxDate);
    const picked = Math.min(Math.max(Date.UTC(y, m - 1, d), minimum), maximum);
    const next = new Date(picked);
    setDay(`${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`);
  };

  const totals = data?.totals || {};
  const money = (fen) => fmtYuan(fen);
  const muted = (text) => <span className="monitor-muted">{text}</span>;

  const supplierColumns = [
    { key: 'label', label: '供应商', render: (row) => <strong>{row.label}</strong> },
    { key: 'calls', label: '调用' },
    { key: 'costFen', label: '成本', render: (row) => money(row.costFen) },
    { key: 'reportedFen', label: '上游实报', render: (row) => row.reportedCalls ? money(row.reportedFen) : '—（不逐笔回报）' },
    { key: 'computedFen', label: '按价目折算', render: (row) => money(row.computedFen) },
    { key: 'unknownCallsSince', label: '未知（配价后）' },
  ];
  const modelColumns = [
    { key: 'model', label: '模型', render: (row) => <><strong>{row.model}</strong>{muted(row.supplierLabel || '')}</> },
    { key: 'modality', label: '类型' },
    { key: 'calls', label: '调用' },
    { key: 'costFen', label: '成本', render: (row) => money(row.costFen) },
    { key: 'reportedFen', label: '上游实报', render: (row) => row.reportedCalls ? money(row.reportedFen) : '—（不逐笔回报）' },
    { key: 'computedFen', label: '按价目折算', render: (row) => money(row.computedFen) },
    { key: 'unknownCallsSince', label: '未知（配价后）' },
  ];
  const lessonColumns = [
    { key: 'seriesTitle', label: '课包 / 课时', render: (row) => <><strong>{row.lessonTitle}</strong><span className="monitor-muted">{row.seriesTitle || '未归属课包'}</span></> },
    { key: 'calls', label: '调用' },
    { key: 'costFen', label: '成本', render: (row) => money(row.costFen) },
    { key: 'unknownCallsSince', label: '未知（配价后）' },
  ];
  const nameColumns = (label, nameKey, extraKey) => [
    { key: nameKey, label, render: (row) => <><strong>{row[nameKey] || '—'}</strong>{extraKey && row[extraKey] ? muted(row[extraKey]) : null}</> },
    { key: 'calls', label: '调用' },
    { key: 'costFen', label: '成本', render: (row) => money(row.costFen) },
    { key: 'unknownCallsSince', label: '未知（配价后）' },
  ];

  const exportReconcile = () => {
    if (!data) return;
    const escape = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
    const yuan = (fen) => (Number(fen || 0) / 100).toFixed(2);
    const lines = [['维度', '名称', '子项', '调用', '成本(元)', '上游实报(元)', '按价目折算(元)', '未知（配价后）'].map(escape).join(',')];
    const push = (kind, name, sub, row) => lines.push([kind, name, sub, row.calls ?? '', yuan(row.costFen), yuan(row.reportedFen), yuan(row.computedFen), row.unknownCallsSince ?? ''].map(escape).join(','));
    for (const row of data.bySupplier || []) push('供应商', row.label, '', row);
    for (const row of data.byModel || []) push('模型', row.model, row.supplierLabel || '', row);
    for (const row of data.byOrg || []) push('机构', row.name, '', row);
    for (const row of data.bySession || []) push('课堂', row.title, row.orgName || '', row);
    for (const row of data.byStudent || []) push('学生', row.name, row.orgName || '', row);
    for (const row of data.byLesson || []) push('课时', row.lessonTitle, row.seriesTitle || '', row);
    const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `monitor-reconcile-${data.day || day}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  return <>
    <div className="monitor-card monitor-reconcile-head">
      <div className="monitor-card-title">对账 · 按北京时间日汇总 <span>供应商 / 模型 / 机构 / 课堂 / 学生</span></div>
      <div className="monitor-controls monitor-reconcile-controls">
        <label>对账日（北京时间）
          <span className="monitor-date-parts">
            <select value={year} onChange={(event) => changeDayPart('year', event.target.value)}>
              {years.map((item) => <option key={item} value={item}>{item} 年</option>)}
            </select>
            <select value={month} onChange={(event) => changeDayPart('month', event.target.value)}>
              {months.map((item) => <option key={item} value={item}>{item} 月</option>)}
            </select>
            <select value={date} onChange={(event) => changeDayPart('day', event.target.value)}>
              {days.map((item) => <option key={item} value={item}>{item} 日</option>)}
            </select>
          </span>
        </label>
        <button type="button" className="monitor-btn" onClick={() => (day === today ? load(today) : setDay(today))}>今天</button>
        <button type="button" className="monitor-btn" onClick={() => load(day)} disabled={loading}>{loading ? '读取中…' : '刷新'}</button>
        <button type="button" className="monitor-btn" onClick={exportReconcile} disabled={!data}>导出 CSV</button>
        <span className="monitor-control-note">成本口径：上游实报（REPORTED）优先；没有实报才按渠道成本价折算（COMPUTED）；都没有记未知，不按 0。正式记账起点 {data?.range?.start ? fmtTime(data.range.start) : '—'}。</span>
      </div>
      {error ? <div className="monitor-banner is-danger">对账读取失败：{error.message || '未知错误'}</div> : null}
      {data?.thresholds?.consumptionSpike !== null && data?.thresholds?.consumptionSpike !== undefined
        && (totals.costFen || 0) / 100 >= data.thresholds.consumptionSpike ? <div className="monitor-banner is-warning">
        当日消耗 ¥{((totals.costFen || 0) / 100).toFixed(2)} 已超过平台阈值 ¥{data.thresholds.consumptionSpike}
      </div> : null}
      {!data && loading ? <div className="monitor-empty">读取中…</div> : null}
    </div>

    {data ? <>
      <div className="monitor-kpis">
        <Kpi label="当日总成本" value={money(totals.costFen)} hint={`上游实报 ${money(totals.reportedFen)} · 折算 ${money(totals.computedFen)}`} />
        <Kpi label="调用" value={totals.calls ?? 0} hint={`成功 ${totals.success ?? 0} · 失败 ${totals.failed ?? 0}`} />
        <Kpi label="未知成本" value={totals.unknownCallsSince ?? 0} hint={`配价后 · 覆盖 ${totals.costCoverageRate ?? '—'}%（全部未知 ${totals.unknownCalls ?? 0}）`} tone={(totals.unknownCallsSince || 0) > 0 ? 'warning' : 'default'} />
        <Kpi label="供应商" value={data.bySupplier?.length ?? 0} hint="按渠道归到实际付款账户" />
      </div>
      <section className="monitor-card">
        <div className="monitor-card-title">xkwuai 逐笔账单核对 <span>只读 · 点按钮才去拉，不随页面加载</span></div>
        <div className="row-actions">
          <button type="button" className="monitor-btn" onClick={loadXkwuai} disabled={xkwuaiLoading}>{xkwuaiLoading ? '拉取中…' : '拉取当天账单'}</button>
          <span className="monitor-muted">上游 quota ÷ 500000 = 元（已含缓存折扣）</span>
        </div>
        {xkwuaiError ? <div className="monitor-banner is-danger">拉取失败：{xkwuaiError.message || '未知错误'}</div> : null}
        {xkwuai ? <>
          <div className="monitor-kpis monitor-kpis-small">
            <Kpi label="上游日志实扣" value={money(xkwuai.actualFen)} hint={`${xkwuai.logCount} 条 · 首条 ${xkwuai.logFirstAt ? fmtTime(xkwuai.logFirstAt) : '—'}`} />
            <Kpi label="日志之后我们记账" value={money(xkwuai.ourFenSinceLog)} hint={`${xkwuai.ourCallsSinceLog} 次调用（同账号）`} />
            <Kpi label="账户余额变化" value={xkwuai.walletDeltaFen === null ? '—' : money(xkwuai.walletDeltaFen)}
              hint={xkwuai.walletDeltaFen === null ? '当天采样不足' : `${xkwuai.walletSamples} 次采样 · 账号全部支出`} />
            <Kpi label="日志差异" value={money(xkwuai.diffFen)} hint="日志之后我们 − 上游实扣"
              tone={Math.abs(xkwuai.diffFen) >= 100 ? 'warning' : 'default'} />
          </div>
          <div className="monitor-muted">渠道 Key 是 API 令牌，与钱包同账号（已实测）；日志只覆盖当前账号看得见的记录，换 Key/账号前的历史调用不在其中，所以差异按「日志首条之后」比较。全天渠道记账 {money(xkwuai.ourFen)} / {xkwuai.ourCalls} 次。</div>
          {xkwuai.byModel?.length ? <div className="monitor-table-wrap top-gap"><table>
            <thead><tr><th>模型</th><th>日志</th><th>上游实扣</th></tr></thead>
            <tbody>{xkwuai.byModel.map((row) => <tr key={row.model}><td>{row.model}</td><td>{row.logs}</td><td>{money(row.actualFen)}</td></tr>)}</tbody>
          </table></div> : null}
        </> : null}
      </section>
      <div className="monitor-muted">上游实报 = 供应商逐笔回传的金额（REPORTED）；xkwuai 不逐笔回传，所以显示「—」，它的实际支出看上面的逐笔账单核对。未知列只算配价基线之后的调用。</div>
      <ReconcileTable title="按供应商" rows={data.bySupplier || []} columns={supplierColumns} />
      <ReconcileTable title="按模型" rows={data.byModel || []} columns={modelColumns} />
      <ReconcileTable title="按机构" rows={data.byOrg || []} columns={nameColumns('机构', 'name')} />
      <ReconcileTable title="按课堂" rows={data.bySession || []} columns={nameColumns('课堂', 'title', 'orgName')} />
      <ReconcileTable title="按学生" rows={data.byStudent || []} columns={nameColumns('学生', 'name', 'orgName')} />
      <ReconcileTable title="按课包 / 课时" rows={data.byLesson || []} columns={lessonColumns} />
      <div className="monitor-muted monitor-reconcile-note">
        RunningHub LLM（备用文本）没有逐笔账单接口，成本按上面配置的峰谷价折算（COMPUTED），可用国内站钱包余额变化做总量核对；
        xkwuai 有逐笔账单（quota ÷ 500000 = 元），可按 request_id 对账。
      </div>
    </> : null}
  </>;
}

function AlertHistory({ api }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const load = async () => {
    setLoading(true); setError(null);
    try { setData(await api.get('admin/dashboard/monitor/alerts/history', { hours: 24, timeoutMs: 20000 })); }
    catch (requestError) { setError(requestError); }
    finally { setLoading(false); }
  };
  useEffect(() => { if (open && !data) load(); }, [open]);
  return <details className="monitor-card monitor-alert-history" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="monitor-card-title">告警历史 <span>近 24 小时 · 按 10 分钟窗口回算{data ? ` · ${data.events.length} 条` : ''}</span></summary>
    {error ? <div className="monitor-banner is-danger">读取失败：{error.message || '未知错误'}</div> : null}
    {loading && !data ? <div className="monitor-empty">读取中…</div> : null}
    {data ? (data.events.length ? <div className="monitor-top">
      {data.events.map((item, index) => <div key={`${item.at}:${item.type}:${index}`} className="monitor-top-row">
        <span className={`monitor-dot is-${item.level === 'danger' ? 'crit' : 'warn'}`} />
        <span className="monitor-code">{item.type}</span>
        <span className="monitor-muted">{fmtTime(item.at)}</span>
        <span className="monitor-top-count">{item.text}</span>
      </div>)}
    </div> : <div className="monitor-empty">近 24 小时没有触发告警</div>) : null}
    <div className="monitor-muted">阈值：余额低于 ¥{data?.thresholds?.balanceLow ?? '—'} · 单日消耗超过 ¥{data?.thresholds?.consumptionSpike ?? '—'}；错误率 ≥5%（且失败 ≥3）告警、≥20% 严重。</div>
  </details>;
}
