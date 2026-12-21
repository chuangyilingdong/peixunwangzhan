import { ApiError, audit, count, errors, id, json, normalizeUser, nowIso, parseJson, q, requireRole, row, rows, transaction, arow, acount, arows, aq, atransaction } from '../lib.js';
import { resolveProjectUsageContext } from '../services/studentContext.js';
// 画布「增量提交」：提交之后画布不锁（SUBMITTED 也能继续生成），课堂结束由 canUseNow 拦
import { isCanvasEditableProjectStatus } from '../../../../packages/shared/src/canvasOutput.js';
import { generationProviderInfo, getGenerationProvider } from '../services/generationProvider.js';
import { assertExternalAiAllowed, assertProviderCapability, normalizeGenerationErrorMessage, normalizeProviderError, PROVIDER_ERROR_CODES } from '../services/providerContract.js';
import { getAiProviderPolicy, isModalityEnabled } from './billingConfig.js';
import { effectiveCapabilities, acceptsFirstFrame, acceptsLastFrame, inputModeShortLabel, normalizeInputModeValue, normalizeAudioRole, requestTemplateFor, AUTO_TEXT_OMNI_MODE } from '../services/modelCapabilities.js';
import { PUBLIC_SITE_URL } from '../config.js';
import { assertSessionAiControls } from '../services/aiControls.js';
import { recordAiUsage } from '../services/creditUsage.js';
import { assertTransition } from '../services/domainState.js';
import { applyGatewayRoute } from '../services/computeGateway.js';
import { priceFenFor, salePriceFenSuccessSql } from '../services/computePool.js';
import { archiveGeneratedAssets } from '../services/generatedAssetArchive.js';
// B2（2026-11-01）：结算时只建**占位行**，字节交给后台归档队列 —— 归档不再堵在"任务完成"上
import { recoverStaleClaims, stageGeneratedAssets, startGeneratedAssetArchiveWorker } from '../services/generatedAssetArchiveQueue.js';
// 2026-11-12：画布 5 秒轮询的汇总缓存（succeeded/failed/costFen + provider 信息）
import { generationSummaryFor, generationProviderInfoFor, invalidateGenerationSummaryFor, invalidateGenerationSummaries } from '../services/generationPollCache.js';
// C2（2026-11-01）：提交侧令牌桶。100 路并发不等于可以对上游同时发 100 个"新建任务"。
import { acquireUpstreamSubmitToken } from '../services/upstreamSubmitGate.js';
// 队列调度规则（纯函数，p195 守卫钉着）：轻模态优先、视频单独限流、视频之间先进先出
import { isHeavyAsyncModality, pickNextStartableIndex, resolveReservedLight } from '../services/asyncGenerationScheduler.js';
// 2026-09-18（用户口径）：`services/courseCuLedger.js` 已**整体删除** —— 那套课包 CU 额度
// （`reserveCourseCu/settleCourseCu/releaseCourseCu`）的 `cu_limit` 全仓无人写，恒 `UNLIMITED`、
// 两张 `student_course_cu_*` 表永远是空的。学生算力额度现在**只有一套、且只观测不拦人**：
// `services/sessionCostCap.js`（每学生 × 每场课堂的消耗观测，`enforced` 恒 false）。
// 这个路由**不再调用它** —— 额度不进生成链路（用户口径：额度是内部看的，不真拦）。

/** 项目归属的课包 id（报表分组用）。失败路径上没有 context，所以这里按课时回查一次。 */
async function seriesIdOf(project) {
  if (!project?.course_lesson_id) return null;
  return (await arow('SELECT series_id FROM course_lessons WHERE id=?', [project.course_lesson_id]))?.series_id || null;
}

const MODALITIES = new Set(['TEXT', 'IMAGE', 'MUSIC', 'VIDEO']);
const MODALITY_LABELS = {
  TEXT: '灵感提示词', IMAGE: '画面素材', MUSIC: '音乐素材',
  VIDEO: '故事短片',
};
/** 网关说「额度用尽」：这是本学生在这节课的钱花完了，不是故障，重试没有意义。 */
const isQuotaExhausted = (code) => String(code || '') === PROVIDER_ERROR_CODES.QUOTA_EXHAUSTED;
const SESSION_CAPABILITY_BY_MODALITY = { IMAGE: 'allowImage', MUSIC: 'allowMusic', VIDEO: 'allowVideo' };
const LESSON_CAPABILITY_BY_MODALITY = { TEXT: 'text', IMAGE: 'image', VIDEO: 'video', MUSIC: 'music' };
// 业务侧「拦在调用前」的错误码：这些不是上游故障，是课堂/能力政策，记 BLOCKED 不是 FAILED。
// 2026-09-18：`SESSION_STUDENT_CALL_CAP`（按**次数**的课堂上限）已退役。
// 同日更正（用户口径）：「学生算力额度只观测、不真拦」—— 一度加过的那个
// 「额度已用完」错误码也**一并删除**（额度不再是任何一条拦截理由，学生端也不显示它）。
// 所以这张表里现在**没有任何额度类错误码**，别再往里加。
const BLOCKED_ERROR_CODES = new Set(['SESSION_AI_PAUSED', 'SESSION_CAPABILITY_DISABLED', 'GENERATION_FIRST_FRAME_REQUIRED', 'MODALITY_DISABLED']);
const GENERATION_PAGE_SIZE = 20;
const asyncGenerationQueue = [];
/**
 * 2026-10-30 用户口径：「上游都是无限并发，不存在 1 路问题」。
 *
 * 原来这里是一个**全局 worker**（`asyncGenerationWorkerRunning` 布尔），所有生成任务
 * 不分模态、不分用户排成一条队。生产实测：8 个学生同时点 MiniMax-H3，每条要 8-9 分钟，
 * 任务按 16:42 → 16:50 → 16:59 → … → 17:39 依次开始，最后一位等了 65 分钟。
 *
 * 现在改成可配置的并发 worker 池（默认 8 路，上限 16）。上游既然不限并发，平台侧就不该
 * 再人为串行；仍保留单进程内的队列 + DB 原子认领（见 processAsyncGeneration 的 claimed.changes），
 * 重复入队的任务只会有一个 worker 真正跑。
 */
// ⚠️ 2026-11-01（C3）：上限从 16 提到 500。16 是"归档还堵在任务完成路径上"时的安全值；
// B2 解耦之后，生成侧只是 I/O 等待（真正稀缺的归档带宽由 generatedAssetArchiveQueue 单独限流），
// 所以这里可以按"上游配额"而不是"内存"来定。生产目标 100 路（AI_GENERATION_CONCURRENCY=100）。
const ASYNC_GENERATION_CONCURRENCY = Math.max(1, Math.min(500, Number(process.env.AI_GENERATION_CONCURRENCY) || 8));
/**
 * 给轻模态（TEXT / IMAGE / MUSIC）预留几路 —— 规则本身在 `services/asyncGenerationScheduler.js`，
 * 这里只负责把环境变量解析出来并夹到合法区间。默认 2：8 路时视频最多占 6 路。
 */
const ASYNC_GENERATION_RESERVED_LIGHT = resolveReservedLight(process.env.AI_GENERATION_RESERVED_LIGHT, ASYNC_GENERATION_CONCURRENCY);
let asyncGenerationActive = 0;
// 视频在跑的条数。单独计数是因为"总槽位"和"视频槽位"是两个上限。
let asyncGenerationActiveHeavy = 0;
// Seedance video tasks can remain queued for several minutes before the
// provider exposes the final URL. Keep the job alive long enough for normal
// queue latency instead of reporting a false generation failure at 120s.
const ASYNC_GENERATION_TIMEOUT_MS = 300000;
const ASYNC_GENERATION_MAX_RETRIES = 2;
const ASYNC_WORKER_ID = `ai-worker-${process.pid}-${id('w').slice(-8)}`;
const ASYNC_RUNNING_LEASE_MS = ASYNC_GENERATION_TIMEOUT_MS + 30000;
// 「服务重启把这次生成打断了」的对外口径：文案是给**学生**看的（客户端直接显示它），
// 说清"结果没拿到、可以重试"，别让人以为要等（也别说"请核查后人工处理"那种给自己看的话）。
const GENERATION_INTERRUPTED_CODE = 'GENERATION_INTERRUPTED';
const GENERATION_INTERRUPTED_MESSAGE = '生成过程中服务重启了，这次的结果没拿到（上游可能已受理）；请重新点一次生成';
export const AI_MODALITIES = [...MODALITIES];

function modalityOf(value) {
  const modality = String(value || 'IMAGE').trim().toUpperCase();
  if (!MODALITIES.has(modality)) throw errors.badRequest('不支持的素材类型', 'UNSUPPORTED_MODALITY');
  return modality;
}

async function ownProject(auth, projectId) {
  // 批次 D：原来的 class.name 取自班级表（class_id 现在恒为 NULL，取了也是空）——
  // 换成**课堂**名（student_projects.class_session_id 指向他进的那个课堂）。
  const project = await arow(`SELECT project.*, lesson.title AS lesson_title, series.title AS series_title, session.title AS session_title
     FROM student_projects project
     LEFT JOIN course_lessons lesson ON lesson.id = project.course_lesson_id
     LEFT JOIN course_series series ON series.id = lesson.series_id
     LEFT JOIN class_sessions session ON session.id = project.class_session_id
     WHERE project.id = ? AND project.student_id = ? AND project.org_id = ?
       AND project.deleted_at IS NULL AND project.status != 'ARCHIVED'`,
    [projectId, auth.user.id, (auth.session?.org_id || auth.user.orgId)]);
  if (!project) throw errors.notFound('项目不存在', 'PROJECT_NOT_FOUND');
  return project;
}

async function packageForUser(user, orgId) {
  return user.billing_package_id ? await arow('SELECT * FROM billing_packages WHERE id = ? AND org_id = ?', [user.billing_package_id, orgId]) : null;
}

// 2026-09-16：删掉「套餐能力」这一层 —— 套餐不再参与「能不能用某个 AI 能力」的判定。
// 现在只看：平台模态开关 + 课堂开放的能力 + 课时开放的能力（后面几条在各自的函数里）。
function assertCapability(modality, session) {
  const sessionCapability = SESSION_CAPABILITY_BY_MODALITY[modality];
  if (!sessionCapability) return;
  if (session && session.capabilities && !session.capabilities[sessionCapability]) throw errors.forbidden('当前课堂未开放该 AI 能力', 'SESSION_CAPABILITY_DISABLED');
}

/**
 * 课时生成框体：每个框体单独配模型与生成参数，学生端按顺序逐个生成、每个框体只能生成一次。
 * 本课该模态没有配框体时不限制（未配置=不限制），配了就必须从框体发起，否则参数与计数都无从对应。
 */
export function resolveLessonGenerationBox(context, modality, boxId) {
  const key = String(modality || '').toUpperCase();
  const boxes = Array.isArray(context?.lesson?.generationBoxes) ? context.lesson.generationBoxes : [];
  const wanted = String(boxId || '').trim();
  if (wanted) {
    const box = boxes.find((item) => item.id === wanted);
    if (!box) throw errors.badRequest('生成框体不存在或已不属于本课', 'GENERATION_BOX_NOT_FOUND');
    if (box.modality !== key) throw errors.badRequest('生成框体类型与请求的素材类型不一致', 'GENERATION_BOX_MODALITY_MISMATCH');
    return box;
  }
  if (!boxes.some((box) => box.modality === key)) return null;
  throw errors.forbidden('请从课时配置的生成框体发起生成', 'GENERATION_BOX_REQUIRED');
}

// 每个框体只能成功生成一次；同一框体的在途任务也算占用（并发点击不会重复扣费）。
async function assertBoxNotGenerated({ projectId, boxId, excludeJobId = '' }) {
  if (!projectId || !boxId) return;
  const inflight = await acount("SELECT COUNT(*) n FROM generation_jobs WHERE project_id=? AND box_id=? AND status IN ('QUEUED','RUNNING') AND id != ?", [projectId, boxId, excludeJobId || '']);
  const generated = await acount('SELECT COUNT(*) n FROM media_assets asset JOIN generation_jobs job ON job.id=asset.job_id WHERE asset.project_id=? AND job.box_id=?', [projectId, boxId]);
  if (Number(inflight || 0) + Number(generated || 0) > 0) throw errors.forbidden('该生成框体已经生成过了', 'GENERATION_BOX_USED');
}

/** 框体占用守卫：供生成链路与扣费类端点共用，保证同一套判断。 */
export async function assertLessonGenerationBox({ context, modality, projectId, boxId, excludeJobId = '' }) {
  const box = resolveLessonGenerationBox(context, modality, boxId);
  if (box) await assertBoxNotGenerated({ projectId, boxId: box.id, excludeJobId });
  return box;
}

/**
 * 视频的「输入画面」按模型声明的方式放行：模型支持多种方式时，学生给什么就用什么，
 * 不再二选一强制（MiniMax-H3 这类文生/图生/首尾帧都支持的模型，以前只能二选一）。
 */
function assertVideoFrames({ modes, firstFrameUrl = '', lastFrameUrl = '', referenceAssets = [], requestedFrames = false, lockedMode = '' }) {
  const list = Array.isArray(modes) && modes.length ? modes : ['TEXT'];
  const hasFirst = Boolean(String(firstFrameUrl || '').trim());
  const hasLast = Boolean(String(lastFrameUrl || '').trim());
  const references = (Array.isArray(referenceAssets) ? referenceAssets : []).filter((item) => item && item.url);
  const acceptsOmni = list.includes('OMNI_REFERENCE');
  // 框体锁了生成方式时，错误文案要说清"这是**这个框体**要的方式"，而不是"模型不支持"——
  // 老师配的是一条课堂规则，学生该看到的是"这节课的这个框体要这么用"（用户 2026-09-21 口径）。
  const lockedLabel = lockedMode ? (inputModeShortLabel(lockedMode, 'VIDEO') || lockedMode) : '';
  const scope = lockedLabel ? `这个框体设置的是「${lockedLabel}」` : '当前视频模型';
  // 上游 MiniMax V2：图生（首/尾帧）与多素材参考互斥，不能混用。
  // ⚠️ 锁成全能参考时**不算混用**：客户端把图当首帧传上来的，我们在 generationOptionsFor 里
  //    已经把它折成参考素材了（否则"锁 omni + 学生连了一张图"会被这条误拦）。
  const framesCounted = requestedFrames && lockedMode !== 'OMNI_REFERENCE';
  if (references.length && (hasFirst || hasLast || framesCounted)) throw errors.badRequest(`${scope}，不能同时给首尾帧和参考素材：请只留一种`, 'GENERATION_MIXED_INPUT_MODES');
  if (references.length && !acceptsOmni) throw errors.forbidden(`${scope}，不接受多素材参考`, 'GENERATION_REFERENCES_UNSUPPORTED');
  if (hasLast && !hasFirst) throw errors.badRequest('尾帧要配合首帧一起用：请先连接一张首帧图', 'GENERATION_LAST_FRAME_WITHOUT_FIRST');
  if (hasFirst && !acceptsFirstFrame(list)) throw errors.forbidden(`${scope}，不需要图片输入 —— 请去掉连线`, 'GENERATION_FIRST_FRAME_UNSUPPORTED');
  if (hasLast && !acceptsLastFrame(list)) throw errors.forbidden(`${scope}，不接受尾帧 —— 请去掉第二张连线图片`, 'GENERATION_LAST_FRAME_UNSUPPORTED');
  // 不支持纯文本（i2v 类）时必须有画面输入，否则上游必然拒绝。
  // ⚠️ 全能参考不在此列：参考是可选的，没连图就按文生视频生成（2026-11-04 用户口径）。
  if (!hasFirst && !references.length && !list.includes('TEXT') && !acceptsOmni) {
    const need = acceptsFirstFrame(list) ? '画面（首帧）' : '参考素材（图片/视频/音频）';
    throw errors.forbidden(`${scope}，需要先连接${need}再生成`, 'GENERATION_FIRST_FRAME_REQUIRED');
  }
}

/**
 * 调用上游之前的预检：课时能力 / 课堂管控 / 套餐能力任一不满足就直接拒绝。
 * 否则会先花钱调一次上游、再在结算时失败并进入重试，重复消耗额度。
 * 结算时仍会再校验一次（异步任务等待期间状态可能变化）。
 */
/**
 * 生成前的门禁：课时能力 / 课堂开关 / 平台模态开关。
 *
 * 导出是**故意**的：VibeCoding 的文档插画（services/vibecodingIllustrations.js）也要走同一套 ——
 * 复制一份迟早会漏掉某条检查，那就等于给文档产物开了一条绕过能力开关的后门。
 * `projectId` 可省：省掉就跳过「框体占用」那条纯画布规则。
 * `model` / `units` 是给算力池算钱用的（单价按模型或模态取；units = 这次要花的次数，
 * 文档插画一次生成 3 张就是 3）。
 */
export async function assertGenerationPreflight({ user, orgId, context, modality, projectId = null, boxId = '', excludeJobId = '', frameCheck = null, model = '', units = 1 }) {
  assertCapability(modality, context.activeSession);
  assertSessionAiControls({ modality, session: context.activeSession, orgId, userId: user.id });
  // 2026-09-18（用户口径）：「学生算力额度只观测、不真拦」—— 这里原来有一行
  // 额度断言（按钱的课堂上限，超了抛 403）。**已删除**：额度不再进生成链路。
  // 观测值仍在（老师端/平台端看得到），但没有任何调用会被它挡住。
  // ⚠️ 别把额度断言加回来当闸门 —— 要拦人得先有用户口径，并连同学生端文案、守卫一起改。
  // 平台模态开关（机构覆盖优先）必须真正拦住调用，不能只影响展示
  if (!(await isModalityEnabled(orgId, modality)).enabled) throw errors.forbidden('平台已关闭该 AI 能力', 'MODALITY_DISABLED');
  const lessonCapability = LESSON_CAPABILITY_BY_MODALITY[modality];
  if (lessonCapability && !(context.lesson?.capabilities || []).includes(lessonCapability)) {
    throw errors.forbidden('本课时未开放该 AI 能力', 'LESSON_CAPABILITY_DISABLED');
  }
  // ⚠️ 「输入画面」这套规则**只对视频成立**（首帧/尾帧/全能参考互斥、必须有画面…）。
  // 图片也会带参考图，而且从 2026-09-17 起图片的 referenceAssets 真的会进 options ——
  // 不限定模态的话，视频这套判据会把图片请求按视频规则拒掉
  // （实测：图片带参考图报「当前视频模型不支持多素材参考」，403）。
  if (frameCheck && String(modality || '').toUpperCase() === 'VIDEO') assertVideoFrames(frameCheck);
  // 框体占用同样属于业务拦截：入队前就能判断，不必等结算
  if (projectId) await assertLessonGenerationBox({ context, modality, projectId, boxId, excludeJobId });
}

function normalizeAsset(value) {
  let metadata = {};
  try { metadata = JSON.parse(value.metadata || '{}'); } catch { metadata = {}; }
  return {
    id: value.id, jobId: value.job_id, projectId: value.project_id, modality: value.modality,
    label: value.label, mimeType: value.mime_type || null, assetUrl: value.asset_url,
    previewUrl: value.preview_url || null, metadata, createdAt: value.created_at,
  };
}

function normalizeJob(value, { assets = [] } = {}) {
  if (!value) return null;
  return {
    id: value.id, projectId: value.project_id, projectTitle: value.project_title || null,
    courseLessonId: value.course_lesson_id || null, courseLessonTitle: value.lesson_title || null,
    // 批次 D：原来是 className（班级名，恒空）→ 换成他进的那个课堂名
    sessionTitle: value.session_title || null, modality: value.modality,
    boxId: value.box_id || null,
    modalityLabel: MODALITY_LABELS[value.modality] || value.modality,
    provider: value.provider, model: value.model, prompt: value.prompt, status: value.status,
    retryOfJobId: value.retry_of_job_id || null, retryCount: Number(value.retry_count || 0), maxRetries: Number(value.max_retries ?? ASYNC_GENERATION_MAX_RETRIES),
    errorCode: value.error_code || null, errorMessage: normalizeGenerationErrorMessage(value.error_message) || null,
    createdAt: value.created_at, startedAt: value.started_at || null, completedAt: value.completed_at || null,
    assets,
  };
}

async function assetsFor(jobId) {
  return (await arows('SELECT * FROM media_assets WHERE job_id = ? ORDER BY created_at DESC', [jobId])).map(normalizeAsset);
}

function jobQuery() {
  return `SELECT job.*, project.title AS project_title, project.course_lesson_id,
                 lesson.title AS lesson_title, session.title AS session_title
          FROM generation_jobs job
          LEFT JOIN student_projects project ON project.id = job.project_id
          LEFT JOIN course_lessons lesson ON lesson.id = project.course_lesson_id
          LEFT JOIN class_sessions session ON session.id = project.class_session_id`;
}

async function jobDetail(jobId, { requireAuth = null } = {}) {
  const job = await arow(jobQuery() + ' WHERE job.id = ?', [jobId]);
  if (!job) return null;
  if (requireAuth && (job.org_id !== requireAuth.user.orgId || job.user_id !== requireAuth.user.id)) return null;
  return normalizeJob(job, { assets: await assetsFor(job.id) });
}

/**
 * 图生视频模型的首帧来源：只认本项目已有的图片素材。
 * 客户端传的是 assetUrl，这里回查 media_assets 确认归属，避免任意外部 URL 被送进上游。
 */
// 站内相对地址（老师上传的素材是 /api/student/file-assets/<id>/download）上游抓不到，
// 只要这个文件是「公开可见」的，就换成绝对地址的公开下载链接再发；不可公开的一律拒绝。
//
// ⚠️ 2026-09-21 修：这里原来**只认站内相对地址**（正则要求以 `/api/...` 开头），而 worker 从
//    job 记录里读出来的是**绝对地址**（入队时就写成 `https://iicili.cyou/api/public/...`）→
//    正则不匹配 → 返回空串 → 首帧/参考在"真正要发请求的那一刻"被**悄悄丢掉**，
//    上游收到的是纯文本请求 → 出来一段与参考毫无关系的作品，任务还成功。
//    （用户这一天报的「完全不一样的内容」就是它：入队时好好的，执行时没了。）
//    所以：**自己域名的绝对地址也要认**。回查数据库用的是文件 id，且只回我们自己站点的公开地址，
//    所以不存在"把外部地址送给上游"的口子 —— 外部地址仍然解析不出来（下面那条反例钉着）。
async function publicFileAssetUrl(value, { ownerUserId = '' } = {}) {
  const raw = String(value || '').trim();
  const base = String(PUBLIC_SITE_URL || '').replace(/\/+$/, '');
  // 摘 origin：自己域名的绝对地址直接摘前缀；域名万一变了（或记录是另一套 PUBLIC_SITE_URL 写的）
  // 就用 pathname 再试一次 —— 只按**路径形状**认领，文件本身仍要在库里查到、且是公开的。
  const candidates = [raw];
  if (base && raw.startsWith(`${base}/`)) candidates.push(raw.slice(base.length));
  else if (/^https?:\/\//i.test(raw)) { try { candidates.push(new URL(raw).pathname); } catch { /* 非法 URL 就用原串 */ } }
  for (const candidate of candidates) {
    const match = candidate.match(/^\/api\/(?:student|public)\/file-assets\/([^/]+)\/download$/);
    if (!match) continue;
    const file = await arow('SELECT id,status,visibility,category,expires_at,owner_type,owner_user_id FROM file_assets WHERE id=?', [match[1]]);
    if (!file || file.status !== 'ACTIVE') continue;
    if (file.expires_at && new Date(file.expires_at).getTime() <= Date.now()) continue;
    if (file.category === 'TEACHING_ASSET') continue;
    // 能不能交给上游：**公开素材**可以；**学生自己的上传**也可以 ——
    // 学生把画布上自己传的图连到"全能参考/图生图"框体上，本来就该能生成（用户 2026-09-21 撞的就是它：
    // 自己传的图是 PRIVATE，被这条挡下 → 参考被静默丢掉 → 还报「需要先连接画面」，完全误导）。
    // 边界：只认**他本人**的文件（别人的私有素材仍然进不来），教学素材照旧一律不发。
    const isOwnUpload = Boolean(ownerUserId) && file.owner_type === 'USER' && String(file.owner_user_id || '') === String(ownerUserId);
    const isPublic = file.visibility === 'PUBLIC_PLATFORM' || file.visibility === 'PUBLIC_RELEASE';
    if (!isOwnUpload && !isPublic) continue;
    return `${base}/api/public/file-assets/${file.id}/download`;
  }
  return '';
}

// 生成用的画面/参考来源：已是绝对地址（生成素材、data URL、本地 mock）直接用，
// 否则尝试升级成公开绝对地址（老师上传的素材走这条）。
async function resolvableAssetUrl(value) {
  const url = String(value || '').trim();
  if (!url || url.length > 2000) return '';
  if (/^(https?:\/\/|data:|mock:\/\/)/i.test(url)) return url;
  return await publicFileAssetUrl(url);
}

// 提示词里的引用芯片 → 上游认的写法。
//
// 画布上学生插的是中文芯片（「图片 1」「视频 1」），上游文档里两种指代写法**不是一个地方写的**，
// 所以按类型分别对齐（2026-09-21 晚复查上游文档后改的）：
//   · 图片 / 视频：**`@Image 1` / `@Video 1`**（原文："多模态场景可用 @Image 1、@Video 1 指代第几个参考素材"）
//     —— 学生画布插的芯片自带 `@`，所以只把中文换成英文、`@` 留着；
//   · 音频：**尖括号 `<Audio 1>`** —— H3 专节「驱动音频与声音参考」的示例原文是
//     `口型跟随 <Audio 1>，说：<d>[中文] 今天的天气真好。</d>`，那个 `<Audio 1>` **没有 `@`**，
//     所以我们把学生写的 `@` 一并吃掉、换成 `<Audio N>`（否则会输出 `@<Audio 1>` 这种四不像）。
// 不翻的话，学生那句「@图片 2 在跳舞然后转场到@图片 1」在上游眼里可能只是普通文字 ——
// 谁是"图片 2"全靠模型猜（用户 2026-09-21 的提示词正是这种：核心语义全压在芯片上）。
//
// ⚠️ 序号要按**实际发出去**的那份参考算：万一有个参考没留住（文件坏了/不给发），
// 后面的序号会前移，直接照抄学生写的号就会指错人。
const CHIP_TYPES = Object.freeze([
  Object.freeze({ cn: '图片', en: 'Image' }),
  Object.freeze({ cn: '视频', en: 'Video' }),
  Object.freeze({ cn: '音频', en: 'Audio', bracket: true }),
]);
export function upstreamPromptWithReferences(prompt, { originalReferences = [], sentReferences = [] } = {}) {
  const text = String(prompt || '');
  if (!text) return text;
  const ofType = (list, cn) => (Array.isArray(list) ? list : [])
    .map((item) => ({ type: String(item?.type || 'IMAGE').toUpperCase(), url: String(item?.url || '').trim() }))
    .filter((item) => item.url && (cn === '图片' ? item.type === 'IMAGE' : cn === '视频' ? item.type === 'VIDEO' : item.type === 'AUDIO'));
  let out = text;
  let touched = false;
  for (const { cn, en, bracket } of CHIP_TYPES) {
    const original = ofType(originalReferences, cn);
    const sent = ofType(sentReferences, cn);
    if (!sent.length) continue;
    sent.forEach((item, index) => {
      const oldIndex = original.findIndex((candidate) => candidate.url === item.url);
      // 没在原始列表里找到（例如框体预置素材）就不动 —— 宁可不翻，也别把学生的号指着别人
      if (oldIndex < 0) return;
      // ⚠️ 用 [ ]? 而不是 s?：字符类不涉及转义（这行被 heredoc 转义掉一层过一次）
      // `(?![0-9])`：别把「音频 10」里的「音频 1」当成 1 号（上限虽然只有 3，但宁可不翻错）
      const pattern = new RegExp((bracket ? '@?' : '') + cn + "[ ]?" + (oldIndex + 1) + "(?![0-9])", "g");
      if (pattern.test(out)) { out = out.replace(pattern, bracket ? `<${en} ${index + 1}>` : `${en} ${index + 1}`); touched = true; }
    });
  }
  return touched ? out : text;
}

// 这个项目的学生是谁 —— publicFileAssetUrl 用它判断"这张图是不是他本人传的"。
async function projectStudentId(projectId) {
  return String((await arow('SELECT student_id FROM student_projects WHERE id=?', [projectId]))?.student_id || '');
}

// 导出是给守卫用的（p125）：入队时解析一次、worker 真正执行时**再解析一次**，
// 这两次必须得到同一个结果。两次不一致 = 首帧/参考在"要发请求的那一刻"被丢掉。
export async function resolveFirstFrameUrl(projectId, sourceAssetUrl) {
  const url = String(sourceAssetUrl || '').trim();
  if (!url || url.length > 2000) return '';
  const asset = await arow("SELECT asset_url FROM media_assets WHERE project_id = ? AND modality = 'IMAGE' AND asset_url = ?", [projectId, url]);
  if (asset) return String(asset.asset_url);
  return await publicFileAssetUrl(url, { ownerUserId: await projectStudentId(projectId) });
}

/**
 * worker 执行时的核对：**入队时交给我们的素材，执行时不能凭空消失**。
 *
 * 2026-09-21：`publicFileAssetUrl` 那时只认站内相对地址，而 job 记录里存的是绝对地址 →
 * worker 第二次解析一律得到空串 → 上游收到的是没有输入的请求 → 出一段与参考无关的作品，
 * 而任务**成功**、日志干净（用户报的「完全不一样的内容」就是它）。
 * 所以这里改成：解析不出来就当场失败，并告诉学生"重新连一张" ——
 * 静默降级成"没有输入"是最糟的结果（比报错糟得多，与「模板带不了参考就当场拒绝」同一条口径）。
 */
function assertMediaResolved({ sourceAssetUrl = '', lastFrameAssetUrl = '', referenceAssets = [], resolvedFirstFrame = '', resolvedLastFrame = '', resolvedReferences = [] }) {
  const missing = [];
  if (String(sourceAssetUrl || '').trim() && !String(resolvedFirstFrame || '').trim()) missing.push('首帧图');
  if (String(lastFrameAssetUrl || '').trim() && !String(resolvedLastFrame || '').trim()) missing.push('尾帧图');
  const wanted = (Array.isArray(referenceAssets) ? referenceAssets : []).filter((item) => item && item.url).length;
  const got = (Array.isArray(resolvedReferences) ? resolvedReferences : []).length;
  if (wanted > got) missing.push('参考素材');
  if (!missing.length) return;
  throw errors.badRequest(
    `${missing.join('、')}现在读不到了（可能已被删除、或不是公开素材）—— 请回到画布重新连一张再生成`,
    'GENERATION_MEDIA_UNRESOLVED',
  );
}

// 描述生音乐：平台先用文本模型把学生的描述写成歌词，再交给音乐模型。
// 这一步不额外扣积分（用户口径：积分模式还没做），失败就让任务失败并说明原因。
const LYRICS_SYSTEM_PROMPT = [
  '你是少儿音乐平台的作词助手。把用户的一句话描述写成适合儿童演唱的中文歌词。',
  '要求：语言简单、正向、有画面感；不要出现暴力、恐怖、成人或广告内容。',
  '只输出歌词本身，不要解释、不要 markdown；用 [Verse] / [Chorus] 标注段落，控制在 3000 字以内。',
].join('');

async function writeLyricsForMusic({ prompt, policy, requestContext = null, auth = null, lessonId = '' }) {
  const description = String(prompt || '').trim();
  if (!description) throw errors.badRequest('请先写下你想要的音乐是什么样子', 'GENERATION_PROMPT_REQUIRED');
  // 作词这一步也是学生在花算力，所以同样按他的令牌走网关（没有 auth 的调用点保持直连）。
  const baseSelection = providerSelectionForModality(policy, 'TEXT');
  const selection = auth
    ? await applyGatewayRoute(baseSelection, { orgId: (auth.session?.org_id || auth.user.orgId), studentId: auth.user.id, lessonId, modality: 'TEXT' })
    : baseSelection;
  const provider = getGenerationProvider(selection);
  try {
    // 作词这一步同样是一次"新建上游任务"，也过提交令牌桶
    await acquireUpstreamSubmitToken();
    const generated = await provider.generate({
      modality: 'TEXT',
      prompt: description,
      title: '歌词',
      messages: [
        { role: 'system', content: LYRICS_SYSTEM_PROMPT },
        { role: 'user', content: `请根据这个描述写一段歌词：${description}` },
      ],
    });
    const text = String(generated?.assets?.[0]?.metadata?.text || '').trim();
    if (!text) throw Object.assign(new Error('作词没有返回内容'), { code: 'GENERATION_EMPTY_RESULT' });
    return text.slice(0, 3000);
  } catch (error) {
    const normalized = normalizeProviderError(error);
    throw errors.badRequest(`平台作词失败：${normalized.message}`, normalized.code || 'LYRICS_GENERATION_FAILED');
  }
}

// 全能参考的素材：只认本项目对应模态的素材（和首帧同一套白名单思路）。
// 上游限制：图片 ≤9、视频 ≤3、音频 ≤3。
const REFERENCE_LIMITS = Object.freeze({ IMAGE: 9, VIDEO: 3, AUDIO: 3 });
const REFERENCE_MODALITIES = Object.freeze({ IMAGE: ['IMAGE'], VIDEO: ['VIDEO'], AUDIO: ['MUSIC'] });

function normalizeReferenceType(value) {
  const text = String(value || '').trim().toUpperCase();
  if (text === 'IMAGE' || text === 'VIDEO' || text === 'AUDIO') return text;
  return '';
}

// 导出是给守卫用的（p109）：参考素材的条数上限必须当场拦，不能静默截断。
export async function resolveReferenceAssets(projectId, value) {
  // 新格式 [{ type, url }]；老格式（字符串数组）按图片处理。
  const list = Array.isArray(value) ? value : [];
  const parsed = [];
  for (const item of list) {
    const raw = typeof item === 'string' ? { type: 'IMAGE', url: item } : (item && typeof item === 'object' ? item : null);
    if (!raw) continue;
    const url = String(raw.url || '').trim();
    if (!url) continue;
    parsed.push({ type: normalizeReferenceType(raw.type) || 'IMAGE', url });
  }
  // 超上限**当场报错**，不静默截断：学生连了 10 张图、我们只发 9 张，出来的是"少了点什么"的结果，
  // 而他完全不知道为什么（与「模板带不了参考就当场拒绝」同一条口径）。上限就是上游文档里那几个数。
  const counts = { IMAGE: 0, VIDEO: 0, AUDIO: 0 };
  for (const item of parsed) counts[item.type] += 1;
  const over = Object.entries(counts).find(([type, used]) => used > REFERENCE_LIMITS[type]);
  if (over) {
    const LABELS = { IMAGE: '张图片', VIDEO: '段视频', AUDIO: '条音频' };
    throw errors.badRequest(`参考素材太多了：这个模型最多 ${REFERENCE_LIMITS[over[0]]} ${LABELS[over[0]]}，你连了 ${over[1]} ${LABELS[over[0]]} —— 请先去掉一些连线`, 'GENERATION_REFERENCES_TOO_MANY');
  }
  const kept = { IMAGE: 0, VIDEO: 0, AUDIO: 0 };
  const out = [];
  const dropped = [];
  for (const item of parsed) {
    const type = item.type;
    if (kept[type] >= REFERENCE_LIMITS[type]) continue;
    const allowed = await arow(
      `SELECT asset_url FROM media_assets WHERE project_id=? AND asset_url=? AND modality IN (${REFERENCE_MODALITIES[type].map(() => '?').join(',')})`,
      [projectId, item.url, ...REFERENCE_MODALITIES[type]],
    );
    const resolved = allowed ? String(allowed.asset_url) : await publicFileAssetUrl(item.url, { ownerUserId: await projectStudentId(projectId) });
    if (!resolved) { dropped.push(item); continue; }
    kept[type] += 1;
    out.push({ type, url: resolved });
  }
  // ⚠️ 一个都没留住 → **当场报错**，别静默变成"没有输入"：
  //    用户 2026-09-21 撞的就是这个 —— 连了两张自己传的图（PRIVATE），两张都被挡下，
  //    结果收到一句「需要先连接画面（首帧）再生成」，而屏幕上明明写着"参考：图片1 图片2"（完全误导）。
  if (!out.length && dropped.length) {
    throw errors.badRequest(
      `连过来的 ${dropped.length} 个素材都不能发给 AI（不是公开素材、也不是你上传的）—— 请换成课堂素材或自己重新上传后再试`,
      'GENERATION_MEDIA_UNUSABLE',
    );
  }
  return out;
}

async function createJobRecord({ auth, project, modality, provider, prompt, retryOfJobId = null, requestContext = null, startImmediately = true, sourceAssetUrl = null, lastFrameAssetUrl = null, referenceAssetUrls = null, boxId = '', requestOptions = null, selection = null }) {
  const jobId = id('generation');
  const now = nowIso();
  // 对外售价观测：快照里的 unitFen 是「按当前公告价算出的售价」，只观测、不扣学生
  // （charged 恒 false，学生账本 usage_records.cost_fen/credits_charged 恒 0）。
  const saleSnapshot = { modality, model: provider.model, unitFen: await priceFenFor({ modality, model: provider.model }), charged: false, baseline: 'OBSERVATION_ONLY', basis: 'OBSERVATION_ONLY', capturedAt: now, route: selection ? { ...selection, apiKey: undefined, gateway: undefined, backup: selection.backup ? { ...selection.backup, apiKey: undefined, gateway: undefined } : undefined } : null };
  await atransaction(async () => await aq(`INSERT INTO generation_jobs(
       id,org_id,user_id,project_id,modality,provider,model,prompt,status,retry_of_job_id,created_at,started_at,source_asset_url,last_frame_asset_url,reference_asset_urls,box_id,request_options
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [jobId, (auth.session?.org_id || auth.user.orgId), auth.user.id, project.id, modality, provider.name, provider.model, prompt, 'QUEUED', retryOfJobId, now, null, sourceAssetUrl, lastFrameAssetUrl, Array.isArray(referenceAssetUrls) && referenceAssetUrls.length ? JSON.stringify(referenceAssetUrls) : null, boxId || null, requestOptions ? JSON.stringify(requestOptions) : null]));
  await aq('UPDATE generation_jobs SET compute_snapshot=? WHERE id=?', [json(saleSnapshot), jobId]);
    if (startImmediately) {
      await assertTransition(auditContext(auth, requestContext), 'generationJob', 'QUEUED', 'RUNNING', { targetType: 'GENERATION_JOB', targetId: jobId, before: { status: 'QUEUED' }, details: { action: 'START' } });
      await aq("UPDATE generation_jobs SET status='RUNNING',started_at=? WHERE id=? AND status='QUEUED'", [now, jobId]);
    }
  return jobId;
}

async function queueItemFromJob(jobId) {
  const job = await arow('SELECT * FROM generation_jobs WHERE id=?', [jobId]);
  if (!job) return null;
  const user = await arow("SELECT * FROM users WHERE id=? AND org_id=? AND status='ACTIVE'", [job.user_id, job.org_id]);
  if (!user) return null;
  const auth = { user: normalizeUser(user, { includeAuthMeta: true }), rawUser: user, org: await arow('SELECT * FROM organizations WHERE id=?', [job.org_id]) };
  const project = await ownProject(auth, job.project_id);
  if (!project) return null;
  return { auth, project, modality: job.modality, prompt: job.prompt, title: '', jobId, sourceAssetUrl: job.source_asset_url || '', lastFrameAssetUrl: job.last_frame_asset_url || '', referenceAssets: parseJson(job.reference_asset_urls, []) || [], boxId: job.box_id || '', requestOptions: parseJson(job.request_options, null) || null, requestContext: null };
}

async function enqueuePersistedJob(jobId, delayMs = 0) {
  const enqueue = async () => {
    const item = await queueItemFromJob(jobId);
    if (!item) return;
    const current = await arow('SELECT status,next_attempt_at FROM generation_jobs WHERE id=?', [jobId]);
    if (current?.status !== 'QUEUED') return;
    if (current.next_attempt_at && Date.parse(current.next_attempt_at) > Date.now()) {
      await enqueuePersistedJob(jobId, Date.parse(current.next_attempt_at) - Date.now());
      return;
    }
    asyncGenerationQueue.push(item);
    drainAsyncGenerationQueue();
  };
  if (delayMs > 0) { const timer = setTimeout(enqueue, delayMs); timer.unref?.(); } else await enqueue();
}

/**
 * 回收**孤儿**的 RUNNING 任务 —— 进程重启后，任何 RUNNING 都意味着原来那个 worker 已经不在了
 * （`worker_id` 里带进程号：`ai-worker-<pid>-<rand>`），上游可能已经受理甚至计费，但结果我们再也拿不回来。
 *
 * ⚠️ 2026-09-21 实测踩到（用户报「上游已经扣钱了，但是这边不返回了…再点击再次生成，也不行了」）：
 *    一次发布重启正好打断了一次视频生成（任务 07:00:38 起、进程 07:02:12 被杀），
 *    而这里原来的写法只回收**租约过期**（>5.5 分钟）的 RUNNING —— 那条才 94 秒，于是被跳过，
 *    再也没人管它：学生那边「结果不出来」，而且这个框体因为**存在 RUNNING 任务**被判
 *    「该生成框体已经生成过了」，**再也点不动**（`assertBoxNotGenerated` 把在途任务也算占用）。
 *    现在按 worker 判：本进程认领过的才算自己的，其余一律收掉 → 任务变 FAILED、框体随之可重试。
 */
async function interruptOrphanedJobs({ workerId = null } = {}) {
  const now = nowIso();
  const clause = workerId ? 'worker_id IS NULL OR worker_id != ?' : '1=1';
  const params = [GENERATION_INTERRUPTED_CODE, GENERATION_INTERRUPTED_MESSAGE, now, ...(workerId ? [workerId] : [])];
  const result = await aq(`UPDATE generation_jobs SET status='FAILED',worker_id=NULL,error_code=?,error_message=?,completed_at=? WHERE status='RUNNING' AND (${clause})`, params);
  return Number(result?.changes || 0);
}

/** 关服时用：把自己认领的任务收掉（这样重启后学生立刻看到"这次中断了、可以重试"，不必等下一次启动）。 */
export async function interruptOwnJobsOnShutdown() {
  try { return await interruptOrphanedJobs({ workerId: ASYNC_WORKER_ID }); }
  catch (error) { console.error('[GENERATION SHUTDOWN ERROR]', error); return 0; }
}

/**
 * 把「generation_jobs 已收尾、compute_attempts 还挂着」的行同步掉。
 *
 * 为什么会有：成功 / 失败 / 中断 / 对账几条路径都只改 generation_jobs；
 * attempt 停在 RUNNING/SUBMITTED，监控台就会一直显示「卡住任务」。
 * 这里只同步 job 已到终态的（SUCCEEDED/FAILED），真正在跑的（QUEUED/RUNNING）不动。
 */
export async function syncTerminalJobAttempts({ limit = 500 } = {}) {
  const rows = await arows(`SELECT a.id, j.status job_status, j.error_code job_error, j.completed_at
      FROM compute_attempts a
      JOIN generation_jobs j ON j.id = a.generation_job_id
      WHERE a.status IN ('RUNNING','SUBMITTED') AND j.status IN ('SUCCEEDED','FAILED')
      LIMIT ?`, [limit]);
  for (const row of rows) {
    if (row.job_status === 'SUCCEEDED') {
      await aq(`UPDATE compute_attempts SET status='SUCCESS', completed_at=COALESCE(completed_at,?)
          WHERE id=? AND status IN ('RUNNING','SUBMITTED')`, [row.completed_at || nowIso(), row.id]);
    } else {
      await aq(`UPDATE compute_attempts SET status='FAILED', completed_at=COALESCE(completed_at,?),
          error_code=COALESCE(error_code,?), error_message=COALESCE(error_message,?)
          WHERE id=? AND status IN ('RUNNING','SUBMITTED')`,
      [row.completed_at || nowIso(), row.job_error || 'GENERATION_FAILED', '任务已收尾（与 generation_jobs 同步）', row.id]);
    }
  }
  // attempt 补成 SUCCESS 会改变 costFen 汇总；有改动才清，避免空转把缓存冲掉。
  if (rows.length) invalidateGenerationSummaries();
  return rows.length;
}

/**
 * 没有 generation_job 的孤儿 attempt：超过 2 小时还在 RUNNING/SUBMITTED 的按放弃收掉。
 * 有 job 的不在这里管（job 还开着的说明真在跑；已收尾的由上面的 sync 处理）。
 */
export async function closeOrphanedAttempts({ olderThanMs = 2 * 3600_000, limit = 200 } = {}) {
  const cutoff = new Date(Date.now() - olderThanMs).toISOString();
  const rows = await arows(`SELECT id FROM compute_attempts
      WHERE status IN ('RUNNING','SUBMITTED') AND generation_job_id IS NULL AND created_at < ?
      LIMIT ?`, [cutoff, limit]);
  for (const row of rows) {
    await aq(`UPDATE compute_attempts SET status='FAILED', completed_at=?,
        error_code='GENERATION_STALE_ABANDONED', error_message='长时间没有任务收尾，按放弃处理'
        WHERE id=? AND status IN ('RUNNING','SUBMITTED')`, [nowIso(), row.id]);
  }
  return rows.length;
}

/** 收尾同步 + 孤儿清理；失败只打日志，不影响生成主流程。 */
export async function sweepStaleAttempts(log = null) {
  try {
    const synced = await syncTerminalJobAttempts();
    const closed = await closeOrphanedAttempts();
    if (synced || closed) (log || console.log)(`[ATTEMPT SWEEP] 同步 ${synced} 条任务收尾、关闭 ${closed} 条孤儿调用`);
    return { synced, closed };
  } catch (error) {
    console.error('[ATTEMPT SWEEP ERROR]', error);
    return { synced: 0, closed: 0 };
  }
}

export async function initializeAsyncGenerationQueue() {
  const now = nowIso();
  console.log(`[生成队列] 并发 ${ASYNC_GENERATION_CONCURRENCY} 路，其中视频最多 ${ASYNC_GENERATION_CONCURRENCY - ASYNC_GENERATION_RESERVED_LIGHT} 路（为图片/文本/音乐预留 ${ASYNC_GENERATION_RESERVED_LIGHT} 路；AI_GENERATION_CONCURRENCY / AI_GENERATION_RESERVED_LIGHT 可覆盖）`);
  // 本进程刚起来：此刻任何 RUNNING 都属于**已经没了**的那个 worker → 全部收掉（含只跑了 94 秒的那种）。
  const interrupted = await interruptOrphanedJobs();
  if (interrupted) console.warn(`[生成队列] 回收了 ${interrupted} 条被中断的生成任务（服务重启，上游结果未知）`);
  // 租约兜底保留：崩溃重启（没走关服钩子）时它照样会把老任务收掉。
  await aq("UPDATE generation_jobs SET status='FAILED',worker_id=NULL,error_code='UPSTREAM_OUTCOME_UNKNOWN',error_message='执行中断，上游结果未知；请核查后人工处理',completed_at=? WHERE status='RUNNING' AND (started_at IS NULL OR started_at < ?)", [now, new Date(Date.now() - ASYNC_RUNNING_LEASE_MS).toISOString()]);
  // 启动时先把「任务已收尾、attempt 还挂着」的历史行同步掉（监控台不再误报卡住）。
  await sweepStaleAttempts();
  for (const { id: jobId } of (await arows("SELECT id FROM generation_jobs WHERE status='QUEUED' AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY created_at", [now]))) { await enqueuePersistedJob(jobId); };
  // ⭐ 2026-11-01（B2）：后台归档队列。先把上次被中断（进程被杀时停在 ARCHIVING）的认领收回，
  //    再启动循环 —— 不收回的话那些行永远停在 ARCHIVING，而认领只认 PENDING，学生就一直拿上游地址。
  await recoverStaleClaims();
  startGeneratedAssetArchiveWorker();
}

async function markJobFailed({ jobId, orgId, userId, project, modality, provider, info, session, error, requestContext = null }) {
  // 业务侧拦截（课时能力 / 套餐能力 / 课堂管控 / 额度）保留原始错误码与文案；
  // 只有真正的上游调用失败才走供应商错误归一化，否则会被误报成「API Key 无效」。
  const normalized = error instanceof ApiError
    ? { code: error.code, message: error.message }
    : normalizeProviderError(error);
  const failCode = normalized.code || error?.code || 'GENERATION_FAILED';
  const failMessage = normalized.message || error?.message || '素材生成失败';
  const failAt = nowIso();
  await atransaction(async () => {
    // 2026-09-18：这里原来要 releaseCourseCu 释放课包 CU 预留（那套已整体删除，恒 UNLIMITED、
    // 从没真的预留过任何东西）。现在失败路径不需要回滚任何额度：按钱的那套是**调用前准入**，
    // 不做预留，也就不存在"失败要退"的问题。
    const currentJob = await arow('SELECT status FROM generation_jobs WHERE id=?', [jobId]);
    if (currentJob) await assertTransition(auditContext({ user: { id: userId, orgId }, rawUser: null }, requestContext), 'generationJob', currentJob.status, 'FAILED', { targetType: 'GENERATION_JOB', targetId: jobId, before: currentJob, details: { errorCode: failCode } });
    await aq("UPDATE generation_jobs SET status='FAILED',worker_id=NULL,error_code=?,error_message=?,completed_at=? WHERE id=?",
      [failCode, String(failMessage).slice(0, 1000), failAt, jobId]);
    await recordAiUsage({
      orgId, userId, projectId: project.id, sessionId: session?.id || null, generationJobId: jobId,
      modality, model: provider.model,
      status: BLOCKED_ERROR_CODES.has(failCode) ? 'BLOCKED' : 'FAILED', failCode,
      // 失败不花学生的钱（cost_fen 记 0 但**仍然记 series_id**，这样池子报表里能看出「有哪些失败调用」）
      costFen: 0, seriesId: await seriesIdOf(project) || null,
      pricing: { compute: provider.compute, source: 'generation', provider: provider.name, mode: info.mode, charged: false, blocked: BLOCKED_ERROR_CODES.has(failCode) },
    });
  });
  invalidateGenerationSummaryFor(userId);
}

/**
 * 生成对账（2026-09-28，用户口径：「按 task_id 对账，而不是调超时」「一起捞」「只补素材不计费」）。
 *
 * 把「**已经提交给上游、上游可能已经出片并计费，而我们这边判了失败**」的任务，按保存下来的
 * 上游任务号（`compute_attempts.task_id`）查回来。两类来源都会掉进这个坑：
 *   · `GENERATION_PROVIDER_TIMEOUT`：上游一直不给结果、到了兜底上限（`AI_PROVIDER_MAX_WAIT_MS`，
 *     默认 30 分钟；2026-09-30 之前是 5 分钟硬顶，那条"到点就走人"已删，见 pollForAsset 上方）；
 *   · `GENERATION_INTERRUPTED`：服务重启时 `interruptOrphanedJobs` 把在跑的 RUNNING 全部收掉。
 * 两种情况下上游任务**都已经受理**、会继续跑、成功、按已受理计费，可我们从此**再没人拿这个号回去查过**
 * —— 学生看不到素材、钱照花。教条与它同源：`pollForAsset` 上方那段
 * 「能查就别重发……未收到公共任务 ID 时，不要推断提交失败或盲目重提 —— **重发会双扣**」。
 *
 * ⚠️ **只补素材、不计费**：这条天生成立 —— `recordAiUsage` 的 `credits_charged` / `cost_fen` 是
 *    **硬编码 0** 的观测账本（见 `services/creditUsage.js`），这里不会有任何学生侧扣费；
 *    usage 记录额外带 `reconciled:true`，报表里能和正常成功区分开。
 * ⚠️ **幂等**：收成 SUCCEEDED 之后就不再是候选；素材进了 `media_assets`，框体占用
 *    （`assertBoxNotGenerated` 数 media_assets）随之生效 → 同一条不会既捞回来又让学生再点一次生成。
 * ⚠️ **不抛错**：单条失败只记日志 —— 调用它的是启动流程/定时器，绝不能被一条烂任务带下去。
 */
export async function reconcileStrandedGenerations({ jobIds = null, limit = 10, minAgeMs = 60_000, maxAgeMs = 14 * 24 * 3600_000, dryRun = false, log = null } = {}) {
  const say = (message) => { if (typeof log === 'function') log(message); };
  // ⚠️ **一轮只能有一个**（2026-09-28 上线当天实测出来的）：每条候选都要去上游取一次产物
  //    再写盘，24MB 的视频一条就要一分钟上下 —— 一轮 10 条会跑十几分钟，而定时器是每 3 分钟一次。
  //    不加这道闸，两轮会重叠着处理**同一条**候选（A 轮查到了、正在归档，B 轮又查一次），
  //    素材就会重复落两份。这里的闸是进程内的（就够：调用方只有这个进程的定时器和运维脚本）。
  if (reconcileInFlight) {
    say('[RECONCILE] 上一轮还没跑完，跳过这一轮');
    return { scanned: 0, results: [], skipped: 'BUSY' };
  }
  reconcileInFlight = true;
  try {
    return await runReconcileSweep({ jobIds, limit, minAgeMs, maxAgeMs, dryRun, log: say });
  } finally {
    reconcileInFlight = false;
  }
}

let reconcileInFlight = false;

async function runReconcileSweep({ jobIds, limit, minAgeMs, maxAgeMs, dryRun, log: say }) {
  const nowMs = Date.now();
  const conditions = ["job.status='FAILED'", "job.modality <> 'TEXT'", "attempt.task_id IS NOT NULL", "attempt.task_id <> ''"];
  const params = [];
  if (Array.isArray(jobIds) && jobIds.length) {
    conditions.push(`job.id IN (${jobIds.map(() => '?').join(',')})`);
    params.push(...jobIds.map((value) => String(value)));
  } else {
    // 太新：上游多半还在跑，下一轮再看（对账是"过一会儿再来看一眼"，不是站在这里等）。
    conditions.push('job.created_at <= ?');
    params.push(new Date(nowMs - Math.max(0, Number(minAgeMs) || 0)).toISOString());
    // 太老：上游多半已经清掉了，别再每次启动都去问一遍。
    conditions.push('job.created_at >= ?');
    params.push(new Date(nowMs - Math.max(0, Number(maxAgeMs) || 0)).toISOString());
  }
  const limitValue = Math.max(1, Math.min(200, Number(limit) || 10));
  const rowsFound = await arows(`
    SELECT job.id job_id, job.project_id, job.org_id, job.user_id, job.modality, job.model, job.prompt,
           attempt.attempt attempt_no, attempt.task_id, attempt.channel_id, attempt.model attempt_model, attempt.call_id
    FROM generation_jobs job
    JOIN compute_attempts attempt ON attempt.generation_job_id = job.id
    WHERE ${conditions.join(' AND ')}
    ORDER BY job.created_at DESC
    LIMIT ?`, [...params, limitValue]);
  // 一条任务可能有多条 attempt（重试过）→ 每个 job 只认**最后一次**带任务号的那条。
  const byJob = new Map();
  for (const item of rowsFound) {
    const previous = byJob.get(item.job_id);
    if (!previous || Number(item.attempt_no || 0) > Number(previous.attempt_no || 0)) byJob.set(item.job_id, item);
  }
  const candidates = [...byJob.values()];
  const policy = candidates.length ? await getAiProviderPolicy() : null;
  const results = [];
  for (const candidate of candidates) {
    const jobId = candidate.job_id;
    try {
      const selection = providerSelectionForModality(policy, candidate.modality, candidate.attempt_model || candidate.model || '');
      // 查上游必须用**当时那条任务实际走的渠道**（和现在路由表里是哪条无关）——
      // 否则会拿着 A 家的接口地址去问 B 家的任务号，只会得到"查不到"。
      const channel = (policy?.channels || []).find((item) => item.id === candidate.channel_id);
      const scoped = channel
        ? { ...selection, provider: channel.provider || selection.provider, model: candidate.attempt_model || channel.model || selection.model,
            endpoint: channel.endpoint || selection.endpoint, channelId: channel.id,
            requestPaths: channel.requestPaths || {}, pollPaths: channel.pollPaths || {},
            requestTemplates: channel.requestTemplates || {}, modelRequestTemplates: channel.modelRequestTemplates || {} }
        : selection;
      const provider = getGenerationProvider(scoped);
      if (typeof provider.queryTask !== 'function') {
        // 静默跳过是最难查的一种"没反应"（2026-09-28 上线当天就差一点被它骗过：以为对账没跑，
        // 其实只是这一轮还在处理别的候选）。所以这里必须留一句话。
        say(`[RECONCILE] job=${jobId} 这个渠道的适配器不支持按任务号查询，跳过`);
        results.push({ jobId, state: 'UNSUPPORTED' });
        continue;
      }
      const queried = await provider.queryTask({
        taskId: candidate.task_id, modality: candidate.modality,
        title: String(candidate.prompt || '').trim().slice(0, 40),
      });
      if (queried.state === 'PENDING') {
        say(`[RECONCILE] job=${jobId} 上游还在跑（task=${candidate.task_id}），下一轮再看`);
        results.push({ jobId, state: 'PENDING' });
        continue;
      }
      if (queried.state !== 'SUCCEEDED') {
        say(`[RECONCILE] job=${jobId} 上游判定 ${queried.state}${queried.message ? `：${queried.message}` : ''}`);
        results.push({ jobId, state: queried.state, message: queried.message || '' });
        continue;
      }
      if (dryRun) {
        say(`[RECONCILE] job=${jobId} 上游有成品（dryRun，未落库）`);
        results.push({ jobId, state: 'SUCCEEDED', dryRun: true });
        continue;
      }
      const archived = await archiveGeneratedAssets([queried.asset], {
        modality: candidate.modality, jobId, ownerUserId: candidate.user_id, ownerOrgId: candidate.org_id,
        log: (message) => say(`[RECONCILE] job=${jobId} ${message}`),
      });
      const asset = archived[0] || queried.asset;
      const assetId = id('asset');
      await aq(`INSERT INTO media_assets(id,job_id,org_id,user_id,project_id,modality,label,mime_type,asset_url,preview_url,metadata,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [
        assetId, jobId, candidate.org_id, candidate.user_id, candidate.project_id, candidate.modality,
        String(asset.label || `${MODALITY_LABELS[candidate.modality] || candidate.modality} 1`).slice(0, 120),
        asset.mimeType || null, String(asset.assetUrl || ''), asset.previewUrl || null,
        json({ ...(asset.metadata || {}), reconciled: true, reconciledAt: nowIso(), upstreamTaskId: candidate.task_id }), nowIso()]);
      await assertTransition(null, 'generationJob', 'FAILED', 'SUCCEEDED', {
        targetType: 'GENERATION_JOB', targetId: jobId, before: { status: 'FAILED' },
        details: { reconciled: true, taskId: candidate.task_id },
      });
      await aq("UPDATE generation_jobs SET status='SUCCEEDED',worker_id=NULL,completed_at=?,error_code=NULL,error_message=NULL WHERE id=? AND status='FAILED'", [nowIso(), jobId]);
      invalidateGenerationSummaryFor(candidate.user_id);
      await recordAiUsage({
        orgId: candidate.org_id, userId: candidate.user_id, projectId: candidate.project_id, generationJobId: jobId,
        modality: candidate.modality, model: scoped.model || candidate.model || '', status: 'SUCCESS',
        pricing: { source: 'generation-reconcile', reconciled: true, charged: false, taskId: candidate.task_id,
          compute: candidate.call_id ? { callId: candidate.call_id } : null },
      });
      await audit({ method: 'SYSTEM', pathname: '/internal/generation-reconcile' }, 'AI_GENERATION_RECONCILED', 'GENERATION_JOB', jobId,
        { status: 'FAILED' }, { status: 'SUCCEEDED', taskId: candidate.task_id, assetId, charged: false }, { orgId: candidate.org_id });
      say(`[RECONCILE] job=${jobId} ✓ 已按 task=${candidate.task_id} 找回素材（只补素材、不计费）`);
      results.push({ jobId, state: 'SUCCEEDED', assetId });
    } catch (error) {
      const message = String(error?.message || error).slice(0, 300);
      say(`[RECONCILE] job=${jobId} 对账失败：${message}`);
      results.push({ jobId, state: 'ERROR', message });
    }
  }
  return { scanned: candidates.length, results };
}

// 对账定时器：每 3 分钟看一眼「已受理但被判失败」的任务。
// ⚠️ `unref()`：不能因为它把进程吊住（验收脚本会 in-process import 这个模块，见 p161）。
const reconcileTimer = setInterval(() => {
  // 先同步「任务已收尾、attempt 还挂着」的行，再做上游对账。
  void sweepStaleAttempts((message) => console.log(message));
  reconcileStrandedGenerations({ limit: 10, log: (message) => console.log(message) })
    .then((outcome) => { if (outcome.results.length) console.log(`[RECONCILE] 本轮扫了 ${outcome.scanned} 条`); })
    .catch((error) => console.error('[RECONCILE ERROR]', error));
}, 180000);
reconcileTimer.unref?.();

async function settleSuccessfulJob({ auth, project, modality, provider, info, jobId, assetPayloads, requestContext = null, usage = null }) {
  await atransaction(async () => {
    const user = await arow("SELECT * FROM users WHERE id = ? AND org_id = ? AND status = 'ACTIVE'", [auth.user.id, (auth.session?.org_id || auth.user.orgId)]);
    const freshProject = await ownProject(auth, project.id);
    if (!user) throw errors.forbidden('学生账号不可用', 'ACCOUNT_DISABLED');
    if (!isCanvasEditableProjectStatus(freshProject.status)) throw errors.conflict('项目已提交，不能继续生成素材', 'PROJECT_NOT_EDITABLE');
    const freshContext = await resolveProjectUsageContext(user, freshProject);
    if (!freshContext.canUseNow) throw errors.forbidden(freshContext.blockReason, freshContext.blockCode);
    assertCapability(modality, freshContext.activeSession);
    assertSessionAiControls({ modality, session: freshContext.activeSession, orgId: (auth.session?.org_id || auth.user.orgId), userId: auth.user.id });
    const lessonCapability = LESSON_CAPABILITY_BY_MODALITY[modality];
    if (lessonCapability && !(freshContext.lesson?.capabilities || []).includes(lessonCapability)) {
      throw errors.forbidden('本课时未开放该 AI 能力', 'LESSON_CAPABILITY_DISABLED');
    }
    // 框体占用在结算时再校验一次：等待期间同一框体可能已被另一次生成占用。
    const settledBoxId = (await arow('SELECT box_id FROM generation_jobs WHERE id=?', [jobId]))?.box_id || '';
    if (settledBoxId) await assertBoxNotGenerated({ projectId: project.id, boxId: settledBoxId, excludeJobId: jobId });
    // 2026-09-13（P4 删积分）：成员 AI 上限 / 周期额度两道刹车已删除，且不再扣积分。
    // 这里只收尾记账；额度不在这一层拦（历史上那句 assertComputePoolBudget 是个从不抛错的空壳，2026-09-18 已删）。
    // C3 前置：上游给了 token 用量就记下来（计费仍是「每次调用 × 单价」，不改口径）
    const firstAssetTokens = assetPayloads.find((asset) => asset?.metadata?.tokens)?.metadata?.tokens || null;
    // P90：优先用 provider 返回的 usage 回执（流式是最后一帧给的），退回产物 metadata 里的那份。
    const recordedUsage = usage || firstAssetTokens || null;
    await recordAiUsage({
      orgId: (auth.session?.org_id || auth.user.orgId), userId: auth.user.id, projectId: project.id,
      sessionId: freshContext.activeSession?.id || null, generationJobId: jobId,
      modality, model: provider.model, status: 'SUCCESS',
      inputTokens: recordedUsage?.inputTokens || 0, outputTokens: recordedUsage?.outputTokens || 0,
      usage: recordedUsage,
      // 算力池账本：成功才花钱，金额 = 本次单价（与调用前预扣用的是同一个函数，所以两边必然一致）
      costFen: parseJson((await arow('SELECT compute_snapshot FROM generation_jobs WHERE id=?', [jobId]))?.compute_snapshot, {})?.unitFen ?? provider.compute?.saleSnapshot?.unitFen ?? await priceFenFor({ modality, model: provider.model }),
      seriesId: freshContext.series?.id || null,
      pricing: { compute: provider.compute, source: 'generation', provider: provider.name, mode: info.mode, costFen: await priceFenFor({ modality, model: provider.model }) },
    });
    for (const [index, asset] of assetPayloads.entries()) {
      const assetId = id('asset');
      await aq(`INSERT INTO media_assets(
           id,job_id,org_id,user_id,project_id,modality,label,mime_type,asset_url,preview_url,metadata,created_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [assetId, jobId, (auth.session?.org_id || auth.user.orgId), auth.user.id, project.id, modality,
          String(asset.label || `${MODALITY_LABELS[modality] || modality} ${index + 1}`).slice(0, 120),
          asset.mimeType || null, String(asset.assetUrl || `mock://generation/${assetId}`), asset.previewUrl || null,
          json(asset.metadata || {}), nowIso()]);
    };
    const currentJob = await arow('SELECT status FROM generation_jobs WHERE id=?', [jobId]);
    await assertTransition(auditContext(auth, requestContext), 'generationJob', currentJob?.status, 'SUCCEEDED', { targetType: 'GENERATION_JOB', targetId: jobId, before: currentJob, details: { modality } });
    await aq("UPDATE generation_jobs SET status='SUCCEEDED',worker_id=NULL,completed_at=? WHERE id=?", [nowIso(), jobId]);
  });
  invalidateGenerationSummaryFor(auth.user.id);
}

export function providerSelectionForModality(policy, modality, modelOverride = '', options = {}) {
  const key = String(modality || '').toUpperCase();
  // 图片有「文生图 / 图生图」两条独立 API、两条渠道（2026-11-04）：调用方知道是哪种就传 options.imageMode，
  // 没配专用路由时回落到「图片」那条（兼容只配一对图片渠道的旧配置）。
  const imageMode = key === 'IMAGE' ? String(options.imageMode || '').trim().toUpperCase() : '';
  const imageModeChannelId = imageMode ? String(policy?.imageModeChannels?.[imageMode] || '') : '';
  const defaultChannelId = imageModeChannelId || policy?.modalityChannels?.[key];
  const defaultChannel = policy?.channels?.find(item => item.id === defaultChannelId);
  const requestedModel = modelOverride || defaultChannel?.model || policy?.model;
  const mapping = policy?.modelRoutes?.find(item => item.modality === key && item.model === requestedModel);
  const channelId = mapping?.channelId || defaultChannelId;
  const channel = Array.isArray(policy?.channels) ? policy.channels.find((item) => item.id === channelId) : null;
  // 官方图 quality（low/medium/high）：策略里配一次，主/备两个 runninghub 适配器都读它。
  const imageQuality = ['low', 'medium', 'high'].includes(String(policy?.imageQuality || '').toLowerCase())
    ? String(policy.imageQuality).toLowerCase()
    : 'low';
  const base = channel
    ? { provider: channel.provider, model: channel.model, channelModel: channel.model, endpoint: channel.endpoint, channelId: channel.id, providerAccountRef: channel.providerAccountRef || null, requestTemplates: channel.requestTemplates || {}, modelRequestTemplates: channel.modelRequestTemplates || {}, requestPaths: channel.requestPaths || {}, pollPaths: channel.pollPaths || {}, upstreamUnitPrices: channel.upstreamUnitPrices || null, modelUnitPrices: channel.modelUnitPrices || null, modelCapabilities: channel.modelCapabilities || {}, imageQuality }
    : { provider: policy.provider, model: policy.model, channelModel: policy.model, endpoint: policy.endpoint, channelId: 'default', requestTemplates: {}, modelRequestTemplates: {}, requestPaths: {}, pollPaths: {}, upstreamUnitPrices: null, modelUnitPrices: null, modelCapabilities: {}, imageQuality };
  const selected = mapping ? { ...base, model: mapping.model } : modelOverride ? { ...base, model: modelOverride } : base;
  // RunningHub 的「模型」就是渠道卡里的 family（endpoint path 由它决定）；课时里的旧模型 ID 不能覆盖它，
  // 否则请求发到 RunningHub 的模型族会错、价格/日志也会记成旧模型。
  if (channel?.provider === 'runninghub') selected.model = channel.model;
  selected.estimatedCostFen = channel?.modelCosts?.[selected.model] ?? channel?.estimatedCostFen ?? null;
  const backupId = mapping
    ? mapping.backupChannelId
    : (imageModeChannelId ? policy?.imageModeBackupChannels?.[imageMode] : policy?.modalityBackupChannels?.[key]);
  const backup = policy?.channels?.find((item) => item.id === backupId);
  if (backup) {
    const backupModel = mapping?.backupModel || backup.model;
    selected.backup = { ...backup, channelId: backup.id, model: backupModel, channelModel: backupModel, upstreamUnitPrices: backup.upstreamUnitPrices || null, modelUnitPrices: backup.modelUnitPrices || null, modelCapabilities: backup.modelCapabilities || {}, estimatedCostFen: backup.modelCosts?.[backupModel] ?? backup.estimatedCostFen ?? null };
  }
  return selected;
}

/**
 * 生成参数：框体定了就以框体为准（学生在课堂里改不了）；框体留空＝平台没指定，
 * 这时采信学生自己选的，但必须落在该模型的能力白名单里（所以依旧绕不过课时限制）。
 * 框体与模型都没给时回落到模型能力的第一项。
 * 输入画面：按该模型声明的方式给 —— 支持文生就可以不带图，支持首帧才用连过来的图/框体预置素材，
 * 支持尾帧才带上尾帧。学生给了模型不支持的画面会被 assertVideoFrames 拦下。
 */
export async function generationOptionsFor({ context, modality, policy, selection, box = null, studentOptions = null, firstFrameUrl = '', lastFrameUrl = '', referenceAssets = [], lyrics = '' }) {
  const key = String(modality || '').toUpperCase();
  if (key === 'MUSIC') {
    const target = box || resolveLessonGenerationBox(context, key, '');
    const mode = String(target?.mode || '').trim().toUpperCase() === 'DESCRIPTION' ? 'DESCRIPTION' : 'LYRICS';
    const channel = Array.isArray(policy?.channels) ? policy.channels.find((item) => item.id === selection?.channelId) : null;
    const capabilities = effectiveCapabilities(channel, key, selection?.model);
    // 歌词模式：学生的输入就是要唱的词，lyrics 留空＝用学生的输入；曲风用模型的默认曲风（上游必填）。
    // 描述模式：学生写的是描述（当曲风），歌词由平台代写后经 lyrics 传进来。
    return { mode, lyrics: mode === 'DESCRIPTION' ? String(lyrics || '').trim() : '', defaultStyle: String(capabilities.defaultStyle || '').trim() };
  }
  if (key !== 'IMAGE' && key !== 'VIDEO') return {};
  const channel = Array.isArray(policy?.channels) ? policy.channels.find((item) => item.id === selection?.channelId) : null;
  const capabilities = effectiveCapabilities(channel, key, selection?.model);
  const target = box || resolveLessonGenerationBox(context, key, '');
  // 「自动」是一个**特殊取值**（框体与学生都没指定比例时，客户端视频那条会明确送 `'auto'`）：
  // 它不是"某个比例"，所以不过白名单 —— 具体翻译见函数末尾的 translateAutoAspectRatio。
  const AUTO_ASPECT = 'auto';
  // 框体没指定 → 用学生选的；选了模型不支持的值当场 400，而不是静默换成别的。
  const chosen = (field, allowed, label) => {
    const locked = String(target?.[field] ?? '').trim();
    if (locked) return locked;
    const value = String(studentOptions?.[field] ?? '').trim();
    if (!value) return '';
    if (value === AUTO_ASPECT && field === 'aspectRatio') return AUTO_ASPECT;
    if (allowed.length && !allowed.includes(value)) {
      throw errors.badRequest(`你选的${label}「${value}」不在该模型支持范围内（可用：${allowed.join('、')}）`, 'GENERATION_PARAM_INVALID');
    }
    return value;
  };
  const options = {
    aspectRatio: chosen('aspectRatio', capabilities.aspectRatios, '比例') || capabilities.aspectRatios[0] || '',
    resolution: chosen('resolution', capabilities.resolutions, '清晰度') || capabilities.resolutions[0] || '',
  };
  if (key === 'IMAGE') {
    // 生图框体也有"生成方式"：文生图（不给参考）/ 图生图（给参考）。
    // 锁定后就有了硬约束 —— 用户 2026-09-21：「如果视频可以做到，生图框体也同样有文生图和图生图的模式」。
    const lockedImageMode = normalizeInputModeValue(target?.inputMode);
    const references = (Array.isArray(referenceAssets) ? referenceAssets : []).filter((item) => item && item.url);
    if (lockedImageMode === 'TEXT' && references.length) {
      throw errors.forbidden('这个框体设置的是「文生图」，不要连参考图 —— 请去掉连线再生成', 'GENERATION_REFERENCES_UNSUPPORTED');
    }
    if (lockedImageMode === 'IMAGE_REFERENCE' && !references.length) {
      throw errors.forbidden('这个框体设置的是「图生图」，请先连一张参考图再生成', 'GENERATION_REFERENCE_REQUIRED');
    }
    // 图片参考：学生把素材连到生图框体，就是「照这张图改」的意思。
    // ⚠️ 这里以前**根本没设过** options.referenceAssets（只有 VIDEO 分支设）——
    // 于是前端就算把连线传上来，也会在这一层被吃掉（2026-09-17 用户报「引用没有真实生效」的三层之一）。
    // 承载它的位置由渠道模板决定（默认模板用 {{referenceImageUrls}} → 顶层 images）。
    if (references.length) {
      const template = requestTemplateFor(
        Array.isArray(policy?.channels) ? policy.channels.find((item) => item.id === selection?.channelId) : null,
        key,
        { model: selection?.model },
      );
      // 模板里没有能放参考图的位置 → 上游收到的请求体里一张图都没有。
      // 这种情况**必须当场拒绝**：静默丢掉的结果是「出来一张跟参考无关的图」，
      // 比报错糟得多（学生会以为模型不听话，其实是图根本没发出去）。与视频那条门禁同一个口径。
      // ⭐ 2026-11-04：RunningHub 的请求体由专用适配器拼（文生图/图生图两条路径），
      //    不依赖渠道的 OpenAI 形状模板；所以不拿「模板里有没有参考占位符」拦它。
      if (channel?.provider !== 'runninghub' && !/\{\{(referenceItems|referenceImageUrls)\}\}/.test(JSON.stringify(template || {}))) {
        throw errors.forbidden('当前图片模型不能带参考图：请去掉连线，或让老师换一个支持参考的模型', 'GENERATION_REFERENCES_UNSUPPORTED');
      }
      options.referenceAssets = references;
    }
  }
  if (key === 'VIDEO') {
    const lockedDuration = Number(target?.durationSeconds);
    const studentDuration = Number(studentOptions?.durationSeconds);
    const duration = Number.isInteger(lockedDuration) && lockedDuration > 0 ? lockedDuration : (Number.isInteger(studentDuration) && studentDuration > 0 ? studentDuration : 0);
    if (duration && capabilities.durations.length && !capabilities.durations.includes(duration)) {
      throw errors.badRequest(`你选的时长「${duration}秒」不在该模型支持范围内（可用：${capabilities.durations.join('、')}秒）`, 'GENERATION_PARAM_INVALID');
    }
    options.durationSeconds = duration || capabilities.durations[0] || 5;
    // 含音频：框体定了就按框体；框体没定（null）按学生选；模型不支持音频时一律不带。
    const lockedAudio = target?.audio;
    options.audio = (lockedAudio === true || lockedAudio === false ? lockedAudio : studentOptions?.audio === true) && capabilities.audio === true;
    // 生成方式：框体锁了就用锁的那种（**这节课要的方式**），没锁才按模型声明自由发挥。
    // ⚠️ 用户 2026-09-21 的口径：「文生视频/图生视频/首尾帧/全能参考是**完全不一样的概念**」——
    //    连 2 张图不等于就是首尾帧：锁成全能参考时，**1 张图也走参考**（不是首帧）。
    //    所以这里把 options.inputModes 收成**一种**，下游（分支、预检、模板选择）全部跟着它走 ——
    //    判断只有一处，不会再出现"客户端按一种、服务端按另一种"。
    const references = (Array.isArray(referenceAssets) ? referenceAssets : []).filter((item) => item && item.url);
    const presetAsset = String(target?.assetUrl || '').trim();
    // 「文生视频 / 全能参考（自动）」（2026-11-02，用户口径：「只需要文生视频或者全能参考，
    // 其他模式都不需要」）：**有没有连线**决定走哪一种，首帧/尾帧完全不参与 ——
    // 学生从"首帧槽"连过来的东西也会被当成参考，不会变成首尾帧。
    const rawLocked = normalizeInputModeValue(target?.inputMode);
    const hasAnyInput = Boolean(references.length || presetAsset
      || String(firstFrameUrl || '').trim() || String(lastFrameUrl || '').trim());
    const effectiveMode = rawLocked === AUTO_TEXT_OMNI_MODE
      ? (hasAnyInput ? 'OMNI_REFERENCE' : 'TEXT')
      : rawLocked;
    const supportedModes = Array.isArray(capabilities.inputModes) ? capabilities.inputModes : [];
    const lockedMode = effectiveMode && supportedModes.includes(effectiveMode) ? effectiveMode : '';
    options.inputModes = lockedMode ? [lockedMode] : (supportedModes.length ? supportedModes : ['TEXT']);
    options.lockedInputMode = lockedMode;
    // 锁成「全能参考」时，**锁定的方式赢过客户端的推断**：连过来的东西一律当参考发，
    // 哪怕只有一张图、哪怕客户端把它当首帧传上来的 —— 这正是用户要的"连 2 张图也可能是参考、不是首尾帧"。
    // ⚠️ 只对**框体锁了 omni**（含"文生/参考（自动）"算出 omni 的情形）生效：
    //    模型自己只声明 omni（而框体没锁）时维持原行为（"能当帧就当帧"，p11 场景 5.7 正面钉着）。
    const forceOmni = effectiveMode === 'OMNI_REFERENCE';
    if ((options.inputModes.includes('OMNI_REFERENCE') && (references.length || presetAsset)) || forceOmni) {
      // 全能参考：这些素材当参考发，不当首/尾帧（上游不允许混用）；框体预置素材也算一张图片参考。
      const presetResolved = await resolvableAssetUrl(presetAsset);
      const frameReferences = [String(firstFrameUrl || '').trim(), String(lastFrameUrl || '').trim()]
        .filter(Boolean).map((url) => ({ type: 'IMAGE', url }));
      const omniReferences = references.length ? references
        : (frameReferences.length ? frameReferences : (presetResolved ? [{ type: 'IMAGE', url: presetResolved }] : []));
      // 没连参考（锁全能参考但这次按纯文生提交）时不走模板占位符检查：
      // 否则「没连线」会被误拦成「当前视频模型不能带参考素材」。
      if (omniReferences.length) {
        // ⚠️ 与图片那条**同一个口径**：模板里没有能放参考的位置 → 上游一张图都收不到。
        //    静默丢掉的结果是「出来一段与参考无关的视频」，比报错糟得多 —— 用户 2026-09-21 撞的就是它
        //    （连了清明上河图当参考，出来的视频跟它毫无关系；根因是默认视频模板里没有 {{referenceItems}}）。
        const referencesTemplate = requestTemplateFor(channel, key, { model: selection?.model, withReferences: true });
        // 同图片那条：RunningHub 由专用适配器拼请求体，不走这里的模板占位符检查。
        if (channel?.provider !== 'runninghub' && !/\{\{(referenceItems|referenceImageUrls)\}\}/.test(JSON.stringify(referencesTemplate || {}))) {
          throw errors.forbidden('当前视频模型不能带参考素材：请去掉连线，或让老师换一个支持参考的模型', 'GENERATION_REFERENCES_UNSUPPORTED');
        }
        // 「连过来的音频怎么用」由**课包锁**（AUDIO_ROLES：对口型＝驱动+保留原声 / 声音参考＝只借音色）。
        // 留空＝对口型（旧课包与"没配过这个字段"的框体行为不变）。模板渲染时会照它决定 content 项的 role。
        options.audioRole = normalizeAudioRole(target?.audioRole);
        // ⚠️ 音频再往前一条：**对口型**时音频是当**驱动**发的（见 modelCapabilities 的 referenceItems），
        //    而渠道模板里的 `audio_control.mode: native` 会把它彻底中和 —— 上游文档写的是
        //    native＝「生成原生音轨，不锁驱动音频」、`add_drive_as_reference`（native 下默认 false）
        //    决定它算不算声音参考；两者都没有 = 这条音频对产物**一点作用都没有**。
        //    学生看到的就是「视频跟音频完全不一样」（用户 2026-09-21 报的）。这是模板里的配置错误，
        //    静默中和比报错糟得多（同「模板带不了参考就当场拒绝」那条口径），当场拒绝并说清怎么改。
        //    ⚠️ 只在**真的发驱动音频**时才拦：课包锁成「声音参考」时根本不发 drive_audio，
        //       钉 native 不会中和任何东西（那条音频照旧是声音参考），不该把课拦死。
        const audioControl = referencesTemplate?.audio_control;
        const drivesAudio = options.audioRole !== 'VOICE_REFERENCE'
          && omniReferences.some((item) => String(item.type || '').toUpperCase() === 'AUDIO');
        if (drivesAudio && String(audioControl?.mode || '').toLowerCase() === 'native' && audioControl?.add_drive_as_reference !== true) {
          throw errors.forbidden('当前视频模型把音轨固定成「原生生成」，连过来的音频不会起作用 —— 请让老师把这个模型的 audio_control 去掉（去掉后：连了音频就按音频驱动并保留它，没连则生成原生音轨）', 'GENERATION_AUDIO_DRIVE_BLOCKED');
        }
        options.referenceAssets = omniReferences;
      }
    } else {
      // 框体挂了预置素材时，它就是首帧（学生不必自己再连一张）。
      const presetFirstFrame = acceptsFirstFrame(options.inputModes) ? await resolvableAssetUrl(presetAsset) : '';
      const resolvedFirstFrame = String(firstFrameUrl || '').trim() || presetFirstFrame;
      if (resolvedFirstFrame) options.firstFrameUrl = resolvedFirstFrame;
      if (lastFrameUrl) options.lastFrameUrl = String(lastFrameUrl).trim();
    }
  }
  // 「自动」画幅的翻译（放在最后：视频这条要看"这次到底带了什么画面"才翻得对）。
  options.aspectRatio = translateAutoAspectRatio({
    value: options.aspectRatio, channel, modality: key, model: selection?.model, options, capabilities,
  });
  return options;
}

/**
 * 「自动」画幅 → 真正发给上游的取值。
 *
 * 用户 2026-09-21 报「生成出来是扁的画面，没有自适应比例」：学生选了「自动」（= 不下发比例、
 * 用模型默认），而模型默认是列表里的**第一个** 16:9 —— 一连接一张 4:3 的图当首帧，
 * 上游会把图**硬拉**成 16:9（上游文档明说：关键帧请求"本服务会执行指定的固定比例"，
 * 不像官方那样忽略它并自适应）。
 *
 * 上游（MiniMax V2）的规矩，逐条对应这里的分支：
 *   · 关键帧请求（首帧/尾帧，且没有参考素材）→ 可传 `adaptive`（也接受别名 `auto`）**读取首帧图比例**；
 *   · 纯文生请求 → **必须**填固定比例；
 *   · 参考请求（全能参考）→ 省略按 16:9，**显式传 adaptive/auto 会报错**。
 * 另外只在"模板确实把比例放在顶层 ratio"时才翻 —— 别的上游/别代模型的请求体形状不同，
 * 不替它们做决定（例如 hailuo 那套把比例放在 metadata.aspect_ratio 里）。
 * 图片那条不翻（图片模型对 `size: auto` 的支持随型号而异，2.0 的文档里没有）：仍取第一个比例。
 */
function translateAutoAspectRatio({ value, channel, modality, model, options = {}, capabilities = {} }) {
  if (String(value || '').trim() !== 'auto') return value;
  const fallback = capabilities.aspectRatios?.[0] || '';
  if (String(modality || '').toUpperCase() !== 'VIDEO') return fallback;
  const template = requestTemplateFor(channel, 'VIDEO', {
    model,
    requiresFirstFrame: Boolean(options.firstFrameUrl),
    withLastFrame: Boolean(options.lastFrameUrl),
    withReferences: Array.isArray(options.referenceAssets) && options.referenceAssets.length > 0,
  });
  const templateRatio = template?.ratio;
  if (typeof templateRatio !== 'string' || !/\{\{aspectRatio\}\}/.test(templateRatio)) return fallback;
  const hasFrame = Boolean(options.firstFrameUrl || options.lastFrameUrl);
  const hasReferences = Array.isArray(options.referenceAssets) && options.referenceAssets.length > 0;
  return hasFrame && !hasReferences ? 'adaptive' : fallback;
}

/**
 * 学生在画布上自选的生成参数（平台把框体参数留空时才生效，见 generationOptionsFor）。
 * 什么都没有时返回 null，避免往库里写空壳。
 */
function studentParamOptionsFrom(body = {}) {
  const text = (value) => (value === undefined || value === null ? '' : String(value).trim().slice(0, 40));
  const duration = body.durationSeconds === undefined || body.durationSeconds === null || body.durationSeconds === '' ? null : Number(body.durationSeconds);
  const options = {
    aspectRatio: text(body.aspectRatio),
    resolution: text(body.resolution),
    durationSeconds: Number.isInteger(duration) && duration > 0 && duration <= 600 ? duration : null,
    audio: body.audio === undefined || body.audio === null ? null : body.audio === true,
  };
  const hasValue = Boolean(options.aspectRatio || options.resolution || options.durationSeconds || options.audio !== null);
  return hasValue ? options : null;
}

/**
 * 只保留真正生效的学生选择：框体已经指定的项以框体为准，不写进去，
 * 否则 request_options 会让人误以为学生改过参数（重试时也会把这些值当学生选择再传一遍）。
 */
function effectiveStudentOptions(box, studentOptions) {
  if (!studentOptions) return null;
  const locked = (value) => value === true || value === false || (value !== null && value !== undefined && String(value).trim() !== '');
  const effective = {};
  if (!locked(box?.aspectRatio) && studentOptions.aspectRatio) effective.aspectRatio = studentOptions.aspectRatio;
  if (!locked(box?.resolution) && studentOptions.resolution) effective.resolution = studentOptions.resolution;
  if (!locked(box?.durationSeconds) && studentOptions.durationSeconds) effective.durationSeconds = studentOptions.durationSeconds;
  if (!locked(box?.audio) && studentOptions.audio !== null) effective.audio = studentOptions.audio;
  return Object.keys(effective).length ? effective : null;
}

function auditContext(auth, ctx = null) {
  return {
    auth,
    req: ctx?.req || null,
    method: ctx?.method || null,
    pathname: ctx?.pathname || null,
  };
}

/**
 * 这次图片生成是「文生图」还是「图生图」——只用于选渠道，不改请求体。
 *   · 框体锁了生成方式 → 按框体；
 *   · 框体留空（自动/学生自选）→ 有没有参考图决定。
 * 参考图此刻还没解析成公网地址，但"有没有"已经够用；解析不出来会在后面单独报错。
 */
export function imageModeForGeneration({ box = null, referenceAssets = [] } = {}) {
  const locked = normalizeInputModeValue(box?.inputMode);
  if (locked === 'TEXT' || locked === 'IMAGE_REFERENCE') return locked;
  const hasReference = (Array.isArray(referenceAssets) ? referenceAssets : [])
    .some((item) => item && String(typeof item === 'string' ? item : item.url || '').trim());
  return hasReference ? 'IMAGE_REFERENCE' : 'TEXT';
}

export async function runGenerationJob({ auth, project, modality, prompt, title, retryOfJobId = null, action = 'AI_GENERATION_CREATE', requestContext = null, sourceAssetUrl = '', lastFrameAssetUrl = '', referenceAssets = [], boxId = '', studentOptions = null }) {
  if (!isCanvasEditableProjectStatus(project.status)) throw errors.conflict('项目已提交，不能继续生成素材', 'PROJECT_NOT_EDITABLE');
  const policy = await getAiProviderPolicy();
  const context = await resolveProjectUsageContext(auth.rawUser, project);
  if (!context.canUseNow) throw errors.forbidden(context.blockReason, context.blockCode);
  const box = resolveLessonGenerationBox(context, modality, boxId);
  // 走网关的话，这里换成「该学生在这节课的令牌」出口；解析不出来就原样直连。
  const providerSelection = await applyGatewayRoute(providerSelectionForModality(policy, modality, box?.model || '', {
    imageMode: String(modality).toUpperCase() === 'IMAGE' ? imageModeForGeneration({ box, referenceAssets }) : '',
  }), {
    orgId: (auth.session?.org_id || auth.user.orgId), studentId: auth.user.id, lessonId: context.lesson?.id || '', modality,
  });
  const provider = getGenerationProvider(providerSelection);
  const info = generationProviderInfo(providerSelection);
  assertExternalAiAllowed({ mode: info.mode, allowStudentExternalContent: policy.allowStudentExternalContent });
  if (info.configured && info.adapterAvailable) assertProviderCapability(provider, modality);
  const resolvedReferences = await resolveReferenceAssets(project.id, referenceAssets);
  // 学生连了参考图，但**一张都没解析出可公开访问的地址**（素材库预置图、上游的过期临时链接、
  // data: 地址都会这样）—— 这时上游其实也收不到任何参考。当场拒绝，别让学生以为「引用生效了」
  // 却拿到一张无关的图（2026-09-17 用户报「引用没有真实生效」的另一条静默路径）。
  // 只对 IMAGE / VIDEO 生效：参考素材本来就只在这两个模态里用。
  {
    const modalityKey = String(modality || '').toUpperCase();
    const requested = (Array.isArray(referenceAssets) ? referenceAssets : [])
      .filter((item) => item && String(typeof item === 'string' ? item : item.url || '').trim());
    if (requested.length && !resolvedReferences.length && (modalityKey === 'IMAGE' || modalityKey === 'VIDEO')) {
      throw errors.forbidden('这张参考图没法发给模型（它不在可公开访问的素材里）：重新上传素材再连一次，或先去掉连线', 'GENERATION_REFERENCE_UNRESOLVED');
    }
  }
  const requestedFirstFrame = await resolveFirstFrameUrl(project.id, sourceAssetUrl);
  const requestedLastFrame = await resolveFirstFrameUrl(project.id, lastFrameAssetUrl);
  const writtenLyrics = String(modality).toUpperCase() === 'MUSIC' && String(box?.mode || '').toUpperCase() === 'DESCRIPTION'
    ? await writeLyricsForMusic({ prompt, policy, requestContext, auth, lessonId: context.lesson?.id || '' })
    : '';
  const options = await generationOptionsFor({
    context, modality, policy, selection: providerSelection, box,
    firstFrameUrl: requestedFirstFrame,
    lastFrameUrl: requestedLastFrame,
    referenceAssets: resolvedReferences,
    lyrics: writtenLyrics,
    studentOptions,
  });
  await assertGenerationPreflight({
    user: auth.rawUser, orgId: (auth.session?.org_id || auth.user.orgId), context, modality, projectId: project.id,
    boxId: box?.id || '', model: provider.model,
    frameCheck: { modes: options.inputModes, firstFrameUrl: options.firstFrameUrl || '', lastFrameUrl: options.lastFrameUrl || '', referenceAssets: options.referenceAssets || [], requestedFrames: Boolean(requestedFirstFrame || requestedLastFrame), lockedMode: options.lockedInputMode || '' },
  });
  const jobId = await createJobRecord({ auth, project, modality, provider, prompt, retryOfJobId, requestContext, sourceAssetUrl: options.firstFrameUrl || null, lastFrameAssetUrl: options.lastFrameUrl || null, referenceAssetUrls: options.referenceAssets || null, boxId: box?.id || '', requestOptions: effectiveStudentOptions(box, studentOptions), selection: providerSelection });
  try {
    const upstreamPrompt = upstreamPromptWithReferences(prompt, { originalReferences: referenceAssets, sentReferences: options.referenceAssets || [] });
    // C2：提交前拿令牌 —— 100 路并发不等于可以对上游同秒发 100 个"新建任务"
    await acquireUpstreamSubmitToken();
    const generated = await provider.generate({ modality, prompt: upstreamPrompt, title, projectId: project.id, userId: auth.user.id, options, computeContext: { orgId: (auth.session?.org_id || auth.user.orgId), userId: auth.user.id, jobId } });
    const assetPayloads = Array.isArray(generated?.assets) ? generated.assets : [];
    if (!assetPayloads.length) throw Object.assign(new Error('生成服务没有返回素材'), { code: 'GENERATION_EMPTY_RESULT' });
    // 上游产物先留一份在我们自己这儿：它给的是**临时地址**，过一阵就 403，
    // 而作品读面只存了那个引用（2026-09-22 实测：getapib.org 那批 21 条里 7 条已经 403）。
    // ⭐ 2026-11-01（B2）：这里**不再当场下载**，只建一条占位行（对外地址立刻固定），
    //    字节由后台归档队列慢慢搬（services/generatedAssetArchiveQueue.js）。
    //    原先把"20MB 已存好"当成任务完成的条件，1000 路并行时 20GB 会把整节课堵在入口带宽上。
    //    建行失败会**退回同步归档**，所以不会留下没人管的上游地址。
    const stagedAssets = await stageGeneratedAssets(assetPayloads, {
      modality, jobId, ownerUserId: auth.user.id, ownerOrgId: (auth.session?.org_id || auth.user.orgId),
    });
    await settleSuccessfulJob({ auth, project, modality, provider, info, jobId, assetPayloads: stagedAssets, requestContext, usage: generated?.usage || null });
    await audit(auditContext(auth, requestContext), action, 'GENERATION_JOB', jobId, retryOfJobId ? { jobId: retryOfJobId } : null, { modality, provider: provider.name }, { orgId: (auth.session?.org_id || auth.user.orgId) });
    const job = await jobDetail(jobId);
    return { job, assets: job.assets };
  } catch (error) {
    await markJobFailed({ jobId, orgId: (auth.session?.org_id || auth.user.orgId), userId: auth.user.id, project, modality, provider, info, session: context?.activeSession, error, requestContext });
    if (error instanceof ApiError) throw error;
    const normalized = normalizeProviderError(error);
    throw errors.badRequest(normalized.message, normalized.code);
  }
}


async function processAsyncGeneration(item) {
  const { auth, project, modality, prompt, title, jobId, requestContext, sourceAssetUrl = '', lastFrameAssetUrl = '', referenceAssets = [], boxId = '', requestOptions = null } = item;
  const policy = await getAiProviderPolicy();
  const persistedJob = await arow('SELECT provider,model,compute_snapshot FROM generation_jobs WHERE id=?', [jobId]);
  // 兼容恢复的旧任务：local-mock 任务继续使用进程环境 provider；新外部任务使用创建时记录的 provider。
  const routedSelection = parseJson(persistedJob?.compute_snapshot, {})?.route || providerSelectionForModality(policy, modality);
  // ⚠️ 必须把 routedSelection **整份**带上（只覆盖 provider/model）。异步 worker 原来只挑了
  //   provider / model / endpoint / channelId 四个字段，把渠道的 **modelRequestTemplates /
  //   requestTemplates / requestPaths / pollPaths 全丢了** → provider 退回内置默认请求体与默认路径 →
  //   MiniMax-H3 被上游拒（"requires the native V2 request in metadata.h3_request"）、
  //   mureka 被拒（"version is required"）；图片恰好因为默认模板就能用，所以只有视频/音乐坏。
  //   2026-09-11 用生产配置实跑复现并修掉（见交接说明第三节）。
  const providerSelection = persistedJob?.provider && persistedJob.provider !== 'local-mock'
    ? { ...routedSelection, provider: persistedJob.provider, model: persistedJob.model }
    : {};
  let context = null;
  let provider = { name: persistedJob?.provider || 'unknown', model: persistedJob?.model || '' };
  let info = { mode: 'unknown' };
  try {
    context = await resolveProjectUsageContext(auth.rawUser, project);
    // 恢复任务也必须重新验证课堂与网关；失败进入统一收尾，不能使 worker 退出。
    const routedByGateway = await applyGatewayRoute(providerSelection, {
      orgId: (auth.session?.org_id || auth.user.orgId), studentId: auth.user.id, lessonId: context.lesson?.id || '', modality,
    });
    routedByGateway.saleSnapshot = parseJson(persistedJob?.compute_snapshot, null);
    provider = getGenerationProvider(routedByGateway);
    info = generationProviderInfo(routedByGateway);
    // 异步任务重算一次「对外售价观测」快照（路由/模型在这时才最终确定）：
    // 只刷新 unitFen/baseline 与模型，**不动 route**，也不改学生账本（cost_fen 恒 0）。
    await aq('UPDATE generation_jobs SET compute_snapshot=? WHERE id=?', [json({
      ...(routedByGateway.saleSnapshot || {}),
      modality, model: provider.model,
      unitFen: await priceFenFor({ modality, model: provider.model }),
      charged: false, baseline: 'OBSERVATION_ONLY', basis: 'OBSERVATION_ONLY',
      route: routedByGateway.saleSnapshot?.route || null,
      capturedAt: nowIso(),
    }), jobId]);
    assertExternalAiAllowed({ mode: info.mode, allowStudentExternalContent: policy.allowStudentExternalContent });
    if (info.configured && info.adapterAvailable) assertProviderCapability(provider, modality);
    const box = resolveLessonGenerationBox(context, modality, boxId);
    const requestedFirstFrame = await resolveFirstFrameUrl(project.id, sourceAssetUrl);
    const requestedLastFrame = await resolveFirstFrameUrl(project.id, lastFrameAssetUrl);
    const resolvedReferences = await resolveReferenceAssets(project.id, referenceAssets);
    // 入队时有的素材、执行时不能凭空消失（2026-09-21 的「完全不一样的内容」就是这里静默丢的）
    assertMediaResolved({
      sourceAssetUrl, lastFrameAssetUrl, referenceAssets,
      resolvedFirstFrame: requestedFirstFrame, resolvedLastFrame: requestedLastFrame, resolvedReferences,
    });
    const writtenLyrics = String(modality).toUpperCase() === 'MUSIC' && String(box?.mode || '').toUpperCase() === 'DESCRIPTION'
      ? await writeLyricsForMusic({ prompt, policy, requestContext, auth, lessonId: context.lesson?.id || '' })
      : '';
    const options = await generationOptionsFor({
      context, modality, policy, selection: routedByGateway, box,
      firstFrameUrl: requestedFirstFrame,
      lastFrameUrl: requestedLastFrame,
      referenceAssets: resolvedReferences,
      lyrics: writtenLyrics,
      studentOptions: requestOptions,
    });
    await assertGenerationPreflight({
      user: auth.rawUser, orgId: (auth.session?.org_id || auth.user.orgId), context, modality, projectId: project.id, boxId: box?.id || '', excludeJobId: jobId, model: provider.model,
      frameCheck: { modes: options.inputModes, firstFrameUrl: options.firstFrameUrl || '', lastFrameUrl: options.lastFrameUrl || '', referenceAssets: options.referenceAssets || [], requestedFrames: Boolean(requestedFirstFrame || requestedLastFrame), lockedMode: options.lockedInputMode || '' },
    });
    const current = await arow('SELECT status FROM generation_jobs WHERE id=?', [jobId]);
    if (!current || current.status !== 'QUEUED') return;
    // 多 worker 并发后，两个 worker 可能同时拿到同一条 QUEUED（重复入队/重试定时器）。
    // 只有真正把状态从 QUEUED 改成 RUNNING 的那个 worker 才能继续，另一个直接退出，
    // 绝不能让同一条任务向上游提交两次（会双扣费）。
    const claimed = await aq("UPDATE generation_jobs SET status='RUNNING',started_at=?,worker_id=?,next_attempt_at=NULL WHERE id=? AND status='QUEUED'", [nowIso(), ASYNC_WORKER_ID, jobId]);
    if (!claimed?.changes) return;
    // 发上游前把提示词里的中文引用芯片翻成上游认的写法（@Image N / @Video N）——
    // 只改发给上游的这份，库里与界面上仍是学生写的中文芯片。
    const upstreamPrompt = upstreamPromptWithReferences(prompt, { originalReferences: referenceAssets, sentReferences: options.referenceAssets || [] });
    // C2：提交前拿令牌 —— 100 路并发不等于可以对上游同秒发 100 个"新建任务"
    await acquireUpstreamSubmitToken();
    const generated = await provider.generate({ modality, prompt: upstreamPrompt, title, projectId: project.id, userId: auth.user.id, options, computeContext: { orgId: (auth.session?.org_id || auth.user.orgId), userId: auth.user.id, jobId } });
    const assetPayloads = Array.isArray(generated?.assets) ? generated.assets : [];
    if (!assetPayloads.length) throw Object.assign(new Error('生成服务没有返回素材'), { code: 'GENERATION_EMPTY_RESULT' });
    // 同上（同步那条路）：⭐ 2026-11-01 起也只建占位行，字节交给后台归档队列。
    const stagedAssets = await stageGeneratedAssets(assetPayloads, {
      modality, jobId, ownerUserId: auth.user.id, ownerOrgId: (auth.session?.org_id || auth.user.orgId),
    });
    await settleSuccessfulJob({ auth, project, modality, provider, info, jobId, assetPayloads: stagedAssets, requestContext, usage: generated?.usage || null });
    await audit(auditContext(auth, requestContext), 'AI_GENERATION_ASYNC_COMPLETE', 'GENERATION_JOB', jobId, null, { modality, provider: provider.name }, { orgId: (auth.session?.org_id || auth.user.orgId) });
  } catch (error) {
    await markJobFailed({ jobId, orgId: (auth.session?.org_id || auth.user.orgId), userId: auth.user.id, project, modality, provider, info, session: context?.activeSession, error, requestContext });
  }
}

function drainAsyncGenerationQueue() {
  for (;;) {
    // 挑选规则见 services/asyncGenerationScheduler.js：轻模态优先、视频单独限流、视频之间先进先出
    const index = pickNextStartableIndex(asyncGenerationQueue, {
      active: asyncGenerationActive,
      activeHeavy: asyncGenerationActiveHeavy,
      concurrency: ASYNC_GENERATION_CONCURRENCY,
      reservedLight: ASYNC_GENERATION_RESERVED_LIGHT,
    });
    if (index < 0) return;
    const item = asyncGenerationQueue.splice(index, 1)[0];
    const heavy = isHeavyAsyncModality(item?.modality);
    asyncGenerationActive += 1;
    if (heavy) asyncGenerationActiveHeavy += 1;
    processAsyncGeneration(item)
      .catch((error) => console.error('[GENERATION WORKER ERROR]', error))
      .finally(() => {
        asyncGenerationActive -= 1;
        if (heavy) asyncGenerationActiveHeavy -= 1;
        drainAsyncGenerationQueue();
      });
  }
}

function validPage(value) {
  const page = Number(value || 1);
  if (!Number.isInteger(page) || page < 1 || page > 10000) throw errors.badRequest('页码必须是 1-10000 的整数', 'INVALID_PAGE');
  return page;
}

function validPageSize(value) {
  const size = Number(value || GENERATION_PAGE_SIZE);
  if (!Number.isInteger(size) || size < 1 || size > 100) throw errors.badRequest('每页数量必须是 1-100 的整数', 'INVALID_PAGE_SIZE');
  return size;
}

async function generationHistory(auth, search) {
  const page = validPage(search.get('page'));
  const pageSize = validPageSize(search.get('pageSize'));
  const modalityInput = search.get('modality');
  const modality = modalityInput ? String(modalityInput).trim().toUpperCase() : null;
  if (modality && !MODALITIES.has(modality)) throw errors.badRequest('不支持的素材类型', 'UNSUPPORTED_MODALITY');
  const status = search.get('status');
  if (status && !['SUCCEEDED', 'FAILED'].includes(status)) throw errors.badRequest('无效的任务状态', 'INVALID_JOB_STATUS');
  const projectId = String(search.get('projectId') || '').trim();
  if (projectId && projectId.length > 100) throw errors.badRequest('projectId 无效', 'PROJECT_REQUIRED');
  const filters = ['job.user_id = ?', 'job.org_id = ?'];
  const orgId = (auth.session?.org_id || auth.user.orgId);
  const params = [auth.user.id, orgId];
  if (modality) { filters.push('job.modality = ?'); params.push(modality); }
  if (status) { filters.push('job.status = ?'); params.push(status); }
  if (projectId) { filters.push('job.project_id = ?'); params.push(projectId); }
  const where = filters.join(' AND ');
  const total = await acount('SELECT COUNT(*) n FROM generation_jobs job WHERE ' + where, params);
  const rawJobs = await arows(jobQuery() + ` WHERE ${where} ORDER BY job.created_at DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize]);
  const assetRows = rawJobs.length
    ? await arows('SELECT * FROM media_assets WHERE job_id IN (' + rawJobs.map(() => '?').join(',') + ') ORDER BY created_at DESC', rawJobs.map((job) => job.id))
    : [];
  const assetsByJob = new Map();
  for (const asset of assetRows) {
    if (!assetsByJob.has(asset.job_id)) assetsByJob.set(asset.job_id, []);
    assetsByJob.get(asset.job_id).push(normalizeAsset(asset));
  }
  const items = rawJobs.map((job) => normalizeJob(job, { assets: assetsByJob.get(job.id) || [] }));
  // 2026-11-12：成功/失败/消耗三个全量聚合走 30 秒缓存（画布只读 items，这三项每次轮询都重算纯属浪费）。
  // total 不受缓存影响：它要跟着过滤条件走，而且分页需要实时值。
  const summaryCounts = await generationSummaryFor(auth.user.id, orgId, async () => {
    const counts = await arow(
      `SELECT COALESCE(SUM(CASE WHEN status = 'SUCCEEDED' THEN 1 ELSE 0 END), 0) AS succeeded,
              COALESCE(SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END), 0) AS failed
       FROM generation_jobs WHERE user_id = ? AND org_id = ?`,
      [auth.user.id, orgId],
    );
    return {
      succeeded: Number(counts?.succeeded || 0),
      failed: Number(counts?.failed || 0),
      // 对外售价口径（2026-09-15）：学生看到的「消耗」= 算力账本里成功尝试的售价快照合计。
      // 原来读 usage_records.cost_fen —— 那一列现行代码恒为 0（平台承担成本、不扣学生），这里永远显示 0。
      costFen: await acount(`SELECT ${salePriceFenSuccessSql()} n FROM compute_attempts WHERE user_id = ? AND org_id = ?`, [auth.user.id, orgId]),
    };
  });
  return {
    page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)),
    summary: {
      total,
      succeeded: summaryCounts.succeeded,
      failed: summaryCounts.failed,
      costFen: summaryCounts.costFen,
    },
    items,
  };
}

function assetUsageStatus(asset, currentSnapshot, snapshots) {
  if (String(currentSnapshot || '').includes(asset.asset_url)) {
    return { used: true, source: 'CURRENT', usedInVersion: null, usedAt: null };
  }
  const hit = [...snapshots].reverse().find((snapshot) => String(snapshot.canvas_snapshot || '').includes(asset.asset_url));
  if (hit) return { used: true, source: 'HISTORY', usedInVersion: Number(hit.version || 0), usedAt: hit.created_at };
  return { used: false, source: null, usedInVersion: null, usedAt: null };
}

/**
 * 学生**正在进行**的课堂（2026-09-13 批次 D 改成课堂口径）。
 *
 * ⚠️ 这里原来走 `classes JOIN class_members` 并要求 `class.current_session_id = session.id`。
 *    班级退场后新课堂的 class_id 是空的，所以它**恒返回空**，进而让下面那句
 *    `scopeBlocked = student_usage_scope !== 'HOME_PRACTICE' && !session` 两个方向都错：
 *      · HOME_PRACTICE 学生 → 恒为 false（等于宣称「不进课堂也能用」，正是被取消的那条通道）；
 *      · FOLLOW_CLASS 学生 → 恒为 true（哪怕课堂正在上，也一直被告知「等待老师开启课堂」）。
 *    改成从**课堂名单**取之后两个方向都对了。真实门禁一直在 studentContext（生成时才拦），
 *    所以这里错了只表现为**展示与口径矛盾**，不是安全洞 —— 但矛盾本身就是 bug。
 */
async function activeAiSessions(user) {
  return await arows(`SELECT session.*, lesson.title AS lesson_title
     FROM session_students part
     JOIN class_sessions session ON session.id = part.session_id
     LEFT JOIN course_lessons lesson ON lesson.id = session.lesson_id
     WHERE part.student_id = ? AND part.org_id = ?
       AND part.status = 'ACTIVE' AND session.status = 'ACTIVE'
     ORDER BY session.started_at DESC`, [user.id, user.org_id]);
}

function normalizeAiSession(value) {
  if (!value) return null;
  return {
    id: value.id, classId: value.class_id, lessonId: value.lesson_id || null, lessonTitle: value.lesson_title || null,
    status: value.status, aiPaused: !!value.ai_paused,
    // 2026-09-18（用户口径，两次更正后的最终口径）：
    //   · `student_call_cap`（按**次数**的上限）已退役，不回显 —— 那是与钱无关、且不生效的旧数；
    //   · 按钱的观测额度（`student_cost_cap_fen`）**也不给学生**：「学生算力额度的设置
    //     目前都是不真拦，都是给我们内部看的」→ 学生既看不到它，也不会被它拦。
    //   所以学生可见的课堂对象里**没有任何额度字段**（`studentCallCap` 恒 null 只是键兼容位）。
    studentCallCap: null,
    capabilities: {
      allowText: value.allow_text === undefined ? true : !!value.allow_text,
      allowImage: !!value.allow_image, allowMusic: !!value.allow_music, allowVideo: !!value.allow_video,
      allowPodcast: !!value.allow_podcast, allowDubbing: !!value.allow_dubbing,
    },
    startedAt: value.started_at,
  };
}

async function studentAiCenter(ctx) {
  const auth = ctx.auth;
  const rawUser = auth.rawUser;
  const orgId = (auth.session?.org_id || auth.user.orgId);
  // 学生可见负载**不带额度**（2026-09-18 用户口径）：观测数字只在老师端/平台端。
  const activeSessions = (await activeAiSessions(rawUser)).map(normalizeAiSession);
  const session = activeSessions[0] || null;
  const capabilities = AI_MODALITIES.map((modality) => {
    const capability = SESSION_CAPABILITY_BY_MODALITY[modality];
    const sessionEnabled = !capability || !session || !session.capabilities || session.capabilities[capability];
    const reasons = [];
    // 2026-09-16：套餐（billing_packages）不再参与能力判定，那两条理由（未绑定套餐 /
    // 套餐未开通该能力）一并删掉 —— 学生看到「套餐」两个字已无从处理，只会来问。
    if (session?.aiPaused) reasons.push('教师已暂停课堂 AI');
    else if (!sessionEnabled) reasons.push('当前课堂未开放');
    // 2026-09-18（用户口径，两次更正后的最终口径）：额度**不是**学生侧的理由 ——
    // 先前的「本课堂 AI 调用次数已达上限」（按次数，已退役）和「本课堂算力额度已用完」
    // （按钱）两条**都不该出现在这里**：额度只观测、不真拦，学生也不该知道内部额度。
    // 别再往 reasons 里加任何额度类文案。
    // 2026-09-13：取消「在家练习」免课堂通道 —— **有许可只代表能看课包信息**，
    // 要进操作环境必须被老师加进课堂、且课堂正在进行。所以这里只看有没有进行中的课堂，
    // 不再看 student_usage_scope（那个字段已退役，见 orgAdmin 建号那段的说明）。
    const scopeBlocked = !session;
    if (scopeBlocked) reasons.push('等老师把你加进课堂并点「开始上课」');
    return {
      modality, label: MODALITY_LABELS[modality], sessionEnabled,
      // 可用性只看「课堂是否开放/是否被暂停/是否在课堂里」——**与额度无关**（额度不拦人）。
      available: sessionEnabled && !session?.aiPaused && !scopeBlocked,
      reasons,
    };
  });
  const jobs = {
    total: await acount('SELECT COUNT(*) n FROM generation_jobs WHERE user_id = ? AND org_id = ?', [auth.user.id, orgId]),
    succeeded: await acount("SELECT COUNT(*) n FROM generation_jobs WHERE user_id = ? AND org_id = ? AND status = 'SUCCEEDED'", [auth.user.id, (auth.session?.org_id || auth.user.orgId)]),
    failed: await acount("SELECT COUNT(*) n FROM generation_jobs WHERE user_id = ? AND org_id = ? AND status = 'FAILED'", [auth.user.id, (auth.session?.org_id || auth.user.orgId)]),
    // 同上：对外售价口径（2026-09-15），不读 usage_records.cost_fen。
    costFen: await acount(`SELECT ${salePriceFenSuccessSql()} n FROM compute_attempts WHERE user_id = ? AND org_id = ?`, [auth.user.id, (auth.session?.org_id || auth.user.orgId)]),
  };
  const assets = await arows(`SELECT asset.*, project.title AS project_title, project.status AS project_status,
            lesson.title AS lesson_title, session.title AS session_title
     FROM media_assets asset
     LEFT JOIN student_projects project ON project.id = asset.project_id
     LEFT JOIN course_lessons lesson ON lesson.id = project.course_lesson_id
     LEFT JOIN class_sessions session ON session.id = project.class_session_id
     WHERE asset.user_id = ? AND asset.org_id = ?
     ORDER BY asset.created_at DESC LIMIT 100`, [auth.user.id, (auth.session?.org_id || auth.user.orgId)]);
  const projects = await arows('SELECT id,canvas_snapshot FROM student_projects WHERE student_id = ? AND org_id = ?', [auth.user.id, (auth.session?.org_id || auth.user.orgId)]);
  const currentByProject = new Map(projects.map((project) => [project.id, project.canvas_snapshot || '']));
  const snapshotsByProject = new Map();
  if (projects.length) {
    const snapshots = await arows('SELECT project_id,version,canvas_snapshot,created_at FROM project_snapshots WHERE project_id IN (' + projects.map(() => '?').join(',') + ') ORDER BY version',
      projects.map((project) => project.id));
    for (const snapshot of snapshots) {
      if (!snapshotsByProject.has(snapshot.project_id)) snapshotsByProject.set(snapshot.project_id, []);
      snapshotsByProject.get(snapshot.project_id).push(snapshot);
    }
  }
  const assetTotal = await acount('SELECT COUNT(*) n FROM media_assets WHERE user_id = ? AND org_id = ?', [auth.user.id, (auth.session?.org_id || auth.user.orgId)]);
  const normalizedAssets = assets.map((asset) => ({
    ...normalizeAsset(asset),
    projectTitle: asset.project_title || null,
    projectStatus: asset.project_status || null,
    courseLessonTitle: asset.lesson_title || null,
    sessionTitle: asset.session_title || null,
    usage: assetUsageStatus(asset, currentByProject.get(asset.project_id), snapshotsByProject.get(asset.project_id) || []),
  }));
  return {
    provider: generationProviderInfo(),
    // 2026-09-13（P4 删积分）：原来的 period（周期额度 allowance/used/remaining）已删除。
    // 学生的剩余额度看**算力池**（按 学生 × 课包 汇总，学生端课时卡片与「我的课程」都能看到。
    // ⚠️ 2026-09-20：「学习统计」那一页已按用户口径整页删除，注释别再指过去）。
    // 批次 D：`usageScope` 不再返回 —— 它对应已退役的 student_usage_scope，读它只会误导。
    activeSessions,
    capabilities,
    jobs,
    assets: {
      stats: {
        total: assetTotal,
        sampled: normalizedAssets.length,
        used: normalizedAssets.filter((item) => item.usage.used).length,
        unused: normalizedAssets.filter((item) => !item.usage.used).length,
      },
      items: normalizedAssets,
    },
  };
}

export async function handleAiGeneration(ctx) {
  const { pathname, method, auth } = ctx;
  if (!pathname.startsWith('/api/ai/')) return null;
  if (pathname === '/api/ai/providers' && method === 'GET') { const policy = await getAiProviderPolicy(); return generationProviderInfo({ provider: policy.provider, model: policy.model, endpoint: policy.endpoint }); }
  requireRole(ctx, ['STUDENT']);

  if (pathname === '/api/ai/center' && method === 'GET') return await studentAiCenter(ctx);
  // 说明：原来的 /api/ai/generations/history（GET 列表 / POST 重试）已删除 ——
  // 它与下方 /api/ai/generations（列表）返回同一份 payload，且没有任何调用方（界面与守卫都没用过）。
  // 保留的是 /api/ai/generations?projectId=…（列表，画布在用）、/history/:jobId（详情）、/cancel（取消）。
  if (pathname === '/api/ai/generations/async' && method === 'POST') {
    const body = ctx.body || {}; const projectId = String(body.projectId || '').trim(); const prompt = String(body.prompt || '').trim(); const title = String(body.title || '').trim().slice(0, 100); const modality = modalityOf(body.modality); const boxId = String(body.boxId || '').trim().slice(0, 64);
    if (!projectId || !prompt) throw errors.badRequest('projectId 和素材描述必填', 'GENERATION_FIELDS_REQUIRED');
    const project = await ownProject(auth, projectId); if (!isCanvasEditableProjectStatus(project.status)) throw errors.conflict('项目已提交，不能继续生成素材', 'PROJECT_NOT_EDITABLE');
    const policy = await getAiProviderPolicy();
    const context = await resolveProjectUsageContext(auth.rawUser, project); if (!context.canUseNow) throw errors.forbidden(context.blockReason, context.blockCode);
    const box = resolveLessonGenerationBox(context, modality, boxId);
    const providerSelection = await applyGatewayRoute(providerSelectionForModality(policy, modality, box?.model || '', {
      imageMode: modality === 'IMAGE' ? imageModeForGeneration({ box, referenceAssets: body.referenceAssets ?? body.referenceAssetUrls }) : '',
    }), {
      orgId: (auth.session?.org_id || auth.user.orgId), studentId: auth.user.id, lessonId: context.lesson?.id || '', modality,
    });
    const provider = getGenerationProvider(providerSelection);
    const info = generationProviderInfo(providerSelection);
    assertExternalAiAllowed({ mode: info.mode, allowStudentExternalContent: policy.allowStudentExternalContent });
    if (info.configured && info.adapterAvailable) assertProviderCapability(provider, modality);
    // 业务预检（平台模态开关 / 课时能力 / 课堂管控 / 框体占用 / 首帧）在入队前拦掉，
    // 别让任务跑一遍上游再失败——与同步路径保持同一套判断。
    const requestedFirstFrame = await resolveFirstFrameUrl(project.id, String(body.sourceAssetUrl || '').trim());
    const requestedLastFrame = await resolveFirstFrameUrl(project.id, String(body.lastFrameAssetUrl || '').trim());
    const writtenLyrics = modality === 'MUSIC' && String(box?.mode || '').toUpperCase() === 'DESCRIPTION'
      ? await writeLyricsForMusic({ prompt, policy, requestContext: ctx, auth, lessonId: context.lesson?.id || '' })
      : '';
    // 平台把框体的比例/清晰度/时长留空时，采纳学生在画布上自选的值（仍按模型能力白名单校验）。
    const studentOptions = studentParamOptionsFrom(body);
    const options = await generationOptionsFor({
      context, modality, policy, selection: providerSelection, box,
      firstFrameUrl: requestedFirstFrame,
      lastFrameUrl: requestedLastFrame,
      referenceAssets: await resolveReferenceAssets(project.id, body.referenceAssets ?? body.referenceAssetUrls),
      lyrics: writtenLyrics,
      studentOptions,
    });
    await assertGenerationPreflight({
      user: auth.rawUser, orgId: (auth.session?.org_id || auth.user.orgId), context, modality, projectId: project.id, boxId: box?.id || '', model: provider.model,
      frameCheck: { modes: options.inputModes, firstFrameUrl: options.firstFrameUrl || '', lastFrameUrl: options.lastFrameUrl || '', referenceAssets: options.referenceAssets || [], requestedFrames: Boolean(requestedFirstFrame || requestedLastFrame), lockedMode: options.lockedInputMode || '' },
    });
    const jobId = await createJobRecord({ auth, project, modality, provider, prompt, requestContext: ctx, startImmediately: false, sourceAssetUrl: options.firstFrameUrl || null, lastFrameAssetUrl: options.lastFrameUrl || null, referenceAssetUrls: options.referenceAssets || null, boxId: box?.id || '', requestOptions: effectiveStudentOptions(box, studentOptions), selection: providerSelection });
    await enqueuePersistedJob(jobId);
    return { job: await jobDetail(jobId), queued: true };
  }
  const cancelMatch = pathname.match(/^\/api\/ai\/generations\/history\/([^/]+)\/cancel$/);
  if (cancelMatch && method === 'POST') {
    const jobId = decodeURIComponent(cancelMatch[1]); const job = await arow('SELECT * FROM generation_jobs WHERE id=? AND user_id=? AND org_id=?', [jobId, auth.user.id, (auth.session?.org_id || auth.user.orgId)]);
    if (!job) throw errors.notFound('生成任务不存在', 'GENERATION_JOB_NOT_FOUND');
    if (!['QUEUED','RUNNING'].includes(job.status)) throw errors.conflict('当前任务不能取消', 'GENERATION_NOT_CANCELABLE');
    // 2026-09-18：取消不再需要释放任何额度（课包 CU 预留那套已删；按钱的那套是准入判断、不预留）。
    await aq("UPDATE generation_jobs SET status='FAILED',worker_id=NULL,cancelled_at=?,error_code='GENERATION_CANCELLED',error_message='用户取消生成',completed_at=? WHERE id=?", [nowIso(), nowIso(), jobId]);
    invalidateGenerationSummaryFor(auth.user.id);
    return await jobDetail(jobId, { requireAuth: auth });
  }
  const detailMatch = pathname.match(/^\/api\/ai\/generations\/history\/([^/]+)$/);
  if (detailMatch && method === 'GET') {
    const job = await jobDetail(decodeURIComponent(detailMatch[1]), { requireAuth: auth });
    if (!job) throw errors.notFound('生成任务不存在', 'GENERATION_JOB_NOT_FOUND');
    return job;
  }

  if (pathname === '/api/ai/generations' && method === 'GET') {
    const projectId = String(ctx.search.get('projectId') || '').trim();
    if (!projectId) throw errors.badRequest('projectId 必填', 'PROJECT_REQUIRED');
    await ownProject(auth, projectId);
    return { provider: await generationProviderInfoFor(() => generationProviderInfo()), ...await generationHistory(auth, new URLSearchParams({ projectId })) };
  }
  if (pathname !== '/api/ai/generations' || method !== 'POST') return null;
  const body = ctx.body || {};
  const projectId = String(body.projectId || '').trim();
  const prompt = String(body.prompt || '').trim();
  const title = String(body.title || '').trim().slice(0, 100);
  const modality = modalityOf(body.modality);
  const boxId = String(body.boxId || '').trim().slice(0, 64);
  if (!projectId || projectId.length > 100) throw errors.badRequest('projectId 必填', 'PROJECT_REQUIRED');
  if (!prompt) throw errors.badRequest('请先写下素材描述', 'GENERATION_PROMPT_REQUIRED');
  if (prompt.length > 2000) throw errors.badRequest('素材描述不能超过 2000 个字符', 'GENERATION_PROMPT_TOO_LONG');
  const project = await ownProject(auth, projectId);
  if (!isCanvasEditableProjectStatus(project.status)) throw errors.conflict('项目已提交，不能继续生成素材', 'PROJECT_NOT_EDITABLE');
  return runGenerationJob({ auth, project, modality, prompt, title, action: 'AI_GENERATION_CREATE', requestContext: ctx, boxId, studentOptions: studentParamOptionsFrom(body) });
}
