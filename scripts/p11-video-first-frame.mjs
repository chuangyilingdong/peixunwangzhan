/**
 * P11 视频「输入画面」守卫测试：按模型声明的支持方式放行（文生 / 图生-首帧 / 首尾帧，可多选）。
 * 使用临时 SQLite，不读取或修改默认 / 生产数据库。
 *
 * 覆盖：
 *  1. 模型只支持图生（i2v 类）时，未连接图片的生成请求被 GENERATION_FIRST_FRAME_REQUIRED 拦截，
 *     且不产生扣费流水；传了不属于本项目的图片地址同样被拦
 *  2. 传本项目图片素材地址时通过守卫，任务被入队，首帧来源落库
 *  3. 模型同时支持文生/图生/首尾帧时：不给图能生成、给图能生成、只给尾帧被拦、
 *     首帧+尾帧能生成且尾帧落库
 *  4. 模型只支持文生时，给图会被 GENERATION_FIRST_FRAME_UNSUPPORTED 拦下
 */
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';

const dir = mkdtempSync(path.join(tmpdir(), 'p11-video-first-frame-'));
process.env.PLATFORM_DATA_DIR = dir;
process.env.PLATFORM_DB_PATH = path.join(dir, 'platform.db');
// RDS 阶段 2：夹具改用数据层（同一个库、驱动无关）。必须是设好 PLATFORM_DB_PATH 之后的**动态** import
const { aq, arow, arows } = await import("../packages/database/src/store.js");

process.env.DEPLOYMENT_MODE = 'local-mock';
process.env.AI_PROVIDER = 'local-mock';

const failures = [];
function check(condition, message) { if (!condition) failures.push(message); }
const now = new Date().toISOString();

async function expectError(fn, code, label) {
  try { await fn(); failures.push(`${label}: expected ${code}`); }
  catch (error) { check(error?.code === code, `${label}: got ${error?.code || error?.message}`); }
}

try {
  const { q, row, normalizeUser, aq, arow } = await import('../apps/server/src/lib.js');
  const { handleAiGeneration } = await import('../apps/server/src/routes/aiGeneration.js');

  await aq("INSERT INTO organizations(id,name,contract_start_at,contract_expires_at,created_at,updated_at) VALUES ('org1','测试机构',?,?,?,?)", [now, now, now, now]);
  await aq("INSERT INTO users(id,org_id,login,display_name,role,password_hash,status,student_usage_scope,billing_package_id,ai_credit_limit,magic_stones,monthly_credit_allowance,created_at,updated_at) VALUES ('stu1','org1','stu1','学生1','STUDENT','x','ACTIVE','HOME_PRACTICE','pkg1',100,100,100,?,?)", [now, now]);
  await aq("INSERT INTO course_series(id,title,owner_type,org_id,visibility,version,sort,status,created_at,updated_at) VALUES ('series1','测试课包','PLATFORM',NULL,'PUBLIC','1.0',1,'PUBLISHED',?,?)", [now, now]);
  // 平台课包「发布」不等于「授权给机构」：机构要看到/使用必须先有一条生效授权（见交接说明第四节）。
  await aq("INSERT INTO course_assignments(id,series_id,org_id,status,assigned_by,assigned_at,expires_at) VALUES ('assign1','series1','org1','ACTIVE',NULL,?,NULL)", [now]);
  // 2026-09-13 起这条链还有下一环：**机构把课包分给学员**（学生进课要求有效学员许可，叠加口径）。
  // 少了它，学生就被 COURSE_GRANT_REQUIRED 拦住 —— 这正是「机构必须有可用次数才能把课包给学生」的落点。
  await aq("INSERT INTO student_course_grants(id,org_id,student_id,series_id,source_assignment_id,granted_at) VALUES ('grant1','org1','stu1','series1','assign1',?)", [now]);
  await aq("INSERT INTO course_lessons(id,series_id,title,sort,status,delivery_mode,classroom_config,canvas_template_snapshot,created_at,updated_at) VALUES ('lesson1','series1','测试课时',1,'PUBLISHED','CANVAS',?,?,?,?)",
    [JSON.stringify({ version: 3 }), '{}', now, now]);
  await aq("INSERT INTO course_lesson_capabilities(lesson_id,capability,created_at) VALUES ('lesson1','video',?)", [now]);
  // 生成框体是素材表里 type=GENERATION_BOX 的素材（id 直接当 boxId 用）
  await aq("INSERT INTO course_lesson_material_groups(id,lesson_id,title,sort,created_at,updated_at) VALUES ('mg1','lesson1','生成框体',1,?,?)", [now, now]);
  await aq("INSERT INTO course_lesson_materials(id,group_id,title,description,material_type,asset_url,snapshot,sort,created_at,updated_at) VALUES ('box-video-1','mg1','素材1','','GENERATION_BOX',NULL,?,1,?,?)", [JSON.stringify({ box: { modality: 'VIDEO', model: 'hailuo-h3-i2v', aspectRatio: '16:9', resolution: '480p', durationSeconds: 5, audio: false }, content: '' }), now, now]);
  await aq("INSERT INTO classes(id,org_id,name,status,current_session_id,created_at,updated_at) VALUES ('class1','org1','测试班级','ACTIVE',NULL,?,?)", [now, now]);
  await aq("INSERT INTO class_members(id,class_id,user_id,role,joined_at) VALUES ('m1','class1','stu1','STUDENT',?)", [now]);
  await aq("INSERT INTO class_curriculum_items(id,class_id,lesson_id,sort,source_series_id,added_at) VALUES ('ci1','class1','lesson1',1,'series1',?)", [now]);
  await aq("INSERT INTO student_projects(id,student_id,org_id,class_id,course_lesson_id,title,status,last_saved_at,created_at,updated_at) VALUES ('proj1','stu1','org1','class1','lesson1','项目','DRAFT',?,?,?)", [now, now, now]);
  await aq("INSERT INTO billing_packages(id,org_id,name,allow_video,status,created_at,updated_at) VALUES ('pkg1','org1','套餐',1,'ACTIVE',?,?)", [now, now]);
  await aq("INSERT INTO generation_jobs(id,org_id,user_id,project_id,modality,provider,model,prompt,status,credits_charged,created_at) VALUES ('job1','org1','stu1','proj1','IMAGE','local-mock','canvas-mock-v1','测试','SUCCEEDED',1,?)", [now]);
  await aq("INSERT INTO media_assets(id,job_id,org_id,user_id,project_id,modality,label,asset_url,created_at) VALUES ('asset1','job1','org1','stu1','proj1','IMAGE','素材','mock://asset1',?)", [now]);

  // 批次 B：门禁第②③步要求「老师把学生排进某个**进行中的课堂**」—— 这条守卫是**进程内**跑的
  // （不起 HTTP 服务），所以直接对同一个库跑夹具补齐这一环；少了它，handleAiGeneration 会在
  // resolveStudentLessonContext 里抛 NOT_IN_CLASSROOM。夹具只认已有许可，不自己造许可。
  const { ensureClassroom } = await import('./lib/classroomFixture.mjs');
  await ensureClassroom(process.env.PLATFORM_DB_PATH);
  await aq("UPDATE student_projects SET class_session_id=(SELECT session_id FROM session_students WHERE student_id='stu1' AND lesson_id='lesson1' AND status='ACTIVE' LIMIT 1) WHERE id='proj1'");

  const dbUser = await arow("SELECT * FROM users WHERE id='stu1'");
  const auth = { user: normalizeUser(dbUser, { includeAuthMeta: true }), rawUser: dbUser, org: await arow("SELECT * FROM organizations WHERE id='org1'") };
  const aiCtx = (body) => ({ pathname: '/api/ai/generations/async', method: 'POST', auth, body, search: new URLSearchParams(), req: { socket: { remoteAddress: '127.0.0.1' } } });

  // 场景 1：i2v 模型缺首帧图，应在入队前被业务拦截
  await expectError(() => handleAiGeneration(aiCtx({ projectId: 'proj1', boxId: 'box-video-1', modality: 'VIDEO', prompt: '夜色江面' })), 'GENERATION_FIRST_FRAME_REQUIRED', 'missing first frame');

  // 场景 2：传外部地址不算首帧（只认本项目图片素材）
  await expectError(() => handleAiGeneration(aiCtx({ projectId: 'proj1', boxId: 'box-video-1', modality: 'VIDEO', prompt: '夜色江面', sourceAssetUrl: 'https://evil.example/x.png' })), 'GENERATION_FIRST_FRAME_REQUIRED', 'foreign first frame');

  // 拦截不产生任何扣费流水
  const spendEntries = await arow("SELECT COUNT(*) AS n FROM credit_entries WHERE direction='OUT'");
  check(Number(spendEntries?.n || 0) === 0, `拦截路径不应产生支出流水，实际 ${spendEntries?.n || 0} 条`);

  // 场景 3：本项目图片素材可以当首帧，任务正常入队
  const queued = await handleAiGeneration(aiCtx({ projectId: 'proj1', boxId: 'box-video-1', modality: 'VIDEO', prompt: '夜色江面', sourceAssetUrl: 'mock://asset1' }));
  check(queued?.queued === true, '合法首帧应返回 queued=true');
  check(Boolean(queued?.job?.id), '合法首帧应创建任务');
  const persisted = await arow("SELECT source_asset_url FROM generation_jobs WHERE id=?", [queued?.job?.id || '']);
  check(persisted?.source_asset_url === 'mock://asset1', `首帧来源应落库，实际 ${persisted?.source_asset_url}`);

  // 默认 i2v 模板把首帧放在顶层 image 字段（上游实测接受的键名，尽管其报错文案写的是 firstFrameUrl），且保留 metadata。
  const { requestTemplateFor, renderRequestTemplate } = await import('../apps/server/src/services/modelCapabilities.js');
  const template = requestTemplateFor({ requestTemplates: {} }, 'VIDEO', { requiresFirstFrame: true });
  const body = renderRequestTemplate(template, { model: 'hailuo-h3-i2v', prompt: '夜色江面', durationSeconds: 5, resolution: '768P', aspectRatio: '16:9', audio: false, firstFrameUrl: 'mock://asset1' });
  check(body.image === 'mock://asset1', 'i2v 默认模板应把首帧写进顶层 image');
  check(body.metadata?.aspect_ratio === '16:9', 'i2v 默认模板应保留 metadata 里的比例');
  const t2v = renderRequestTemplate(requestTemplateFor({ requestTemplates: {} }, 'VIDEO'), { model: 'seedance-2.0-global-mini-t2v', prompt: '夜色', durationSeconds: 5, resolution: '480p', aspectRatio: '16:9', audio: false });
  check(!('image' in t2v), '文生视频默认模板不应带上首帧字段');

  // 场景 5：模型声明「文生 + 图生 + 首尾帧」时，给什么用什么，不再二选一强制
  const policy = {
    provider: 'local-mock', model: 'canvas-mock-v1',
    channels: [{
      id: 'ch-video', name: '生视频', provider: 'local-mock', model: 'canvas-mock-v1', models: ['omni-video', 't2v-only', 'reference-only'],
      endpoint: 'https://api.example.com/v1', protocol: 'CHAT', requestTemplates: {}, modelMappings: [],
      modelCapabilities: {
        'omni-video': { inputModes: ['TEXT', 'FIRST_FRAME', 'FIRST_LAST_FRAME', 'OMNI_REFERENCE'] },
        'reference-only': { inputModes: ['OMNI_REFERENCE'] },
        't2v-only': { inputModes: ['TEXT'] },
      },
    }],
    modalityChannels: { VIDEO: 'ch-video' },
  };
  await aq("UPDATE platform_settings SET ai_provider_policy=? WHERE id=1", [JSON.stringify(policy)]);
  // 每个框体只能成功生成一次，所以给每种输入方式各配一个框体
  for (const [index, boxId] of ['box-omni-text', 'box-omni-first', 'box-omni-last', 'box-omni-frames'].entries()) {
    await aq("INSERT INTO course_lesson_materials(id,group_id,title,description,material_type,asset_url,snapshot,sort,created_at,updated_at) VALUES (?, 'mg1', ?, '', 'GENERATION_BOX', NULL, ?, ?, ?, ?)", [boxId, `全能模型${index + 1}`, JSON.stringify({ box: { modality: 'VIDEO', model: 'omni-video', aspectRatio: '16:9', resolution: '480p', durationSeconds: 5, audio: false }, content: '' }), index + 2, now, now]);
  }
  await aq("INSERT INTO course_lesson_materials(id,group_id,title,description,material_type,asset_url,snapshot,sort,created_at,updated_at) VALUES ('box-t2v','mg1','只文生','','GENERATION_BOX',NULL,?,3,?,?)", [JSON.stringify({ box: { modality: 'VIDEO', model: 't2v-only', aspectRatio: '16:9', resolution: '480p', durationSeconds: 5, audio: false }, content: '' }), now, now]);
  await aq("INSERT INTO media_assets(id,job_id,org_id,user_id,project_id,modality,label,asset_url,created_at) VALUES ('asset2','job1','org1','stu1','proj1','IMAGE','尾帧素材','mock://asset2',?)", [now]);

  const omniCtx = (boxId, extra) => aiCtx({ projectId: 'proj1', boxId, modality: 'VIDEO', prompt: '夜色江面缓缓推移', ...extra });

  // 5.1 全能模型不给图：走文生，不再被强制要首帧
  const omniText = await handleAiGeneration(omniCtx('box-omni-text', {}));
  check(omniText?.queued === true, '支持文生的模型不给图也应能生成');
  check(!(await arow("SELECT source_asset_url FROM generation_jobs WHERE id=?", [omniText?.job?.id || '']))?.source_asset_url, '文生任务不应带首帧来源');

  // 5.2 全能模型给首帧：走图生模板
  const omniFirst = await handleAiGeneration(omniCtx('box-omni-first', { sourceAssetUrl: 'mock://asset1' }));
  check(omniFirst?.queued === true, '全能模型给首帧应能生成');
  check((await arow("SELECT source_asset_url FROM generation_jobs WHERE id=?", [omniFirst?.job?.id || '']))?.source_asset_url === 'mock://asset1', '图生任务应记下首帧来源');

  // 5.3 只给尾帧：尾帧必须配合首帧
  await expectError(() => handleAiGeneration(omniCtx('box-omni-last', { lastFrameAssetUrl: 'mock://asset2' })), 'GENERATION_LAST_FRAME_WITHOUT_FIRST', 'last frame without first');

  // 5.4 首帧 + 尾帧：任务入队，两份来源都落库
  const omniFrames = await handleAiGeneration(omniCtx('box-omni-frames', { sourceAssetUrl: 'mock://asset1', lastFrameAssetUrl: 'mock://asset2' }));
  check(omniFrames?.queued === true, '首尾帧应能生成');
  const framesJob = await arow("SELECT source_asset_url,last_frame_asset_url FROM generation_jobs WHERE id=?", [omniFrames?.job?.id || '']);
  check(framesJob?.source_asset_url === 'mock://asset1' && framesJob?.last_frame_asset_url === 'mock://asset2', `首尾帧来源都应落库，实际 ${JSON.stringify(framesJob)}`);

  // 5.4b 框体锁「全能参考」但不给图：按文生视频生成（参考是可选的，不是门票）
  await aq("INSERT INTO course_lesson_materials(id,group_id,title,description,material_type,asset_url,snapshot,sort,created_at,updated_at) VALUES ('box-omni-locked-text','mg1','锁全能参考·不给图','','GENERATION_BOX',NULL,?,8,?,?)", [JSON.stringify({ box: { modality: 'VIDEO', model: 'omni-video', inputMode: 'OMNI_REFERENCE', aspectRatio: '16:9', resolution: '480p', durationSeconds: 5, audio: false }, content: '' }), now, now]);
  const lockedOmniText = await handleAiGeneration(omniCtx('box-omni-locked-text', {}));
  check(lockedOmniText?.queued === true, '锁全能参考但不给图也应能生成（按文生）');
  check(!(await arow("SELECT source_asset_url FROM generation_jobs WHERE id=?", [lockedOmniText?.job?.id || '']))?.source_asset_url, '锁全能参考的文生任务不应带首帧来源');

  // 5.5 只支持文生的模型：给图要被拦
  await expectError(() => handleAiGeneration(aiCtx({ projectId: 'proj1', boxId: 'box-t2v', modality: 'VIDEO', prompt: '夜色江面', sourceAssetUrl: 'mock://asset1' })), 'GENERATION_FIRST_FRAME_UNSUPPORTED', 'text-only model with frame');

  // 5.6 首尾帧模板：首帧放 image、尾帧放 last_frame
  const framesTemplate = requestTemplateFor({ requestTemplates: {} }, 'VIDEO', { requiresFirstFrame: true, withLastFrame: true });
  const framesBody2 = renderRequestTemplate(framesTemplate, { model: 'omni-video', prompt: '夜色', durationSeconds: 5, resolution: '480p', aspectRatio: '16:9', audio: false, firstFrameUrl: 'mock://asset1', lastFrameUrl: 'mock://asset2' });
  check(framesBody2.image === 'mock://asset1' && framesBody2.last_frame === 'mock://asset2', `首尾帧模板应同时带两张图，实际 ${JSON.stringify(framesBody2).slice(0, 160)}`);

  // 5.7 只声明「全能参考」的模型：给首帧也算受支持（不该报 FIRST_FRAME_UNSUPPORTED）
  await aq("INSERT INTO course_lesson_materials(id,group_id,title,description,material_type,asset_url,snapshot,sort,created_at,updated_at) VALUES ('box-ref','mg1','只全能参考','','GENERATION_BOX',NULL,?,4,?,?)", [JSON.stringify({ box: { modality: 'VIDEO', model: 'reference-only', aspectRatio: '16:9', resolution: '480p', durationSeconds: 5, audio: false }, content: '' }), now, now]);
  const refOnly = await handleAiGeneration(aiCtx({ projectId: 'proj1', boxId: 'box-ref', modality: 'VIDEO', prompt: '夜色江面缓缓推移', sourceAssetUrl: 'mock://asset1' }));
  check(refOnly?.queued === true, '只声明全能参考的模型给首帧也应能生成');

  // 5.7b 全能参考的参考是**可选**的：锁成全能参考但没连图时按文生视频提交（2026-11-04 用户口径：
  // 「哪怕没图可连，用全能参考也可以的，也可以文生」）——参考不是门票。
  await aq("INSERT INTO course_lesson_materials(id,group_id,title,description,material_type,asset_url,snapshot,sort,created_at,updated_at) VALUES ('box-ref-text','mg1','只全能参考不给图','','GENERATION_BOX',NULL,?,8,?,?)", [JSON.stringify({ box: { modality: 'VIDEO', model: 'reference-only', inputMode: 'OMNI_REFERENCE', aspectRatio: '16:9', resolution: '480p', durationSeconds: 5, audio: false }, content: '' }), now, now]);
  const refOnlyText = await handleAiGeneration(aiCtx({ projectId: 'proj1', boxId: 'box-ref-text', modality: 'VIDEO', prompt: '夜色江面缓缓推移' }));
  check(refOnlyText?.queued === true, '锁成全能参考但没连图也应能按文生视频生成');
  check(!(await arow("SELECT source_asset_url FROM generation_jobs WHERE id=?", [refOnlyText?.job?.id || '']))?.source_asset_url, '全能参考按文生提交时不应带首帧来源');

  // 5.8 全能参考：多张参考图能生成并落库；与首/尾帧不能混用
  await aq("INSERT INTO course_lesson_materials(id,group_id,title,description,material_type,asset_url,snapshot,sort,created_at,updated_at) VALUES ('box-omni-ref','mg1','全能参考','','GENERATION_BOX',NULL,?,5,?,?)", [JSON.stringify({ box: { modality: 'VIDEO', model: 'omni-video', aspectRatio: '16:9', resolution: '480p', durationSeconds: 5, audio: false }, content: '' }), now, now]);
  await expectError(() => handleAiGeneration(aiCtx({ projectId: 'proj1', boxId: 'box-omni-ref', modality: 'VIDEO', prompt: '夜色江面缓缓推移', sourceAssetUrl: 'mock://asset1', referenceAssets: [{ type: 'IMAGE', url: 'mock://asset2' }] })), 'GENERATION_MIXED_INPUT_MODES', 'frames + references');
  const omniRefs = await handleAiGeneration(aiCtx({ projectId: 'proj1', boxId: 'box-omni-ref', modality: 'VIDEO', prompt: '夜色江面缓缓推移', referenceAssets: [{ type: 'IMAGE', url: 'mock://asset1' }, { type: 'IMAGE', url: 'mock://asset2' }] }));
  check(omniRefs?.queued === true, '全能参考给多张参考图应能生成');
  const refsJob = await arow("SELECT reference_asset_urls FROM generation_jobs WHERE id=?", [omniRefs?.job?.id || '']);
  check(String(refsJob?.reference_asset_urls || '').includes('mock://asset1') && String(refsJob?.reference_asset_urls || '').includes('mock://asset2'), `参考素材应落库，实际 ${refsJob?.reference_asset_urls}`);
  check(String(refsJob?.reference_asset_urls || '').includes('"type":"IMAGE"'), `参考素材应带类型，实际 ${refsJob?.reference_asset_urls}`);

  // 5.10 参考素材只认本项目对应模态的素材：外站地址 / 不存在的视频素材都会被丢掉
  await aq("INSERT INTO course_lesson_materials(id,group_id,title,description,material_type,asset_url,snapshot,sort,created_at,updated_at) VALUES ('box-omni-ref2','mg1','全能参考2','','GENERATION_BOX',NULL,?,6,?,?)", [JSON.stringify({ box: { modality: 'VIDEO', model: 'omni-video', aspectRatio: '16:9', resolution: '480p', durationSeconds: 5, audio: false }, content: '' }), now, now]);
  // ⚠️ 口径变更（2026-09-21 晚）：原来这里是"过滤掉、请求照样生成"—— 但那等于**静默把学生连的参考丢了**：
  //    他屏幕上写着「参考：图片1 图片2」，出来的却是一段纯文生视频（用户当晚撞的正是这一类）。
  //    现在：**一个都留不住就当场报错**（GENERATION_MEDIA_UNUSABLE），说清"连过来的素材不能发给 AI"。
  await expectError(() => handleAiGeneration(aiCtx({ projectId: 'proj1', boxId: 'box-omni-ref2', modality: 'VIDEO', prompt: '夜色江面缓缓推移', referenceAssets: [{ type: 'IMAGE', url: 'https://evil.example/x.png' }, { type: 'VIDEO', url: 'mock://asset1' }] })), 'GENERATION_MEDIA_UNUSABLE', '外站/类型不匹配的参考一个都留不住时要当场报错');
  const filteredJob = await arow("SELECT COUNT(*) n FROM generation_jobs WHERE box_id='box-omni-ref2'");
  check(Number(filteredJob?.n || 0) === 0, '被拦下的请求不该落任何任务');

  // 5.11b 老师上传的「画布素材」（公开可见）可以当参考：相对地址会升级成上游可抓的绝对地址
  await aq("INSERT INTO file_assets(id,owner_type,storage_kind,file_name,mime_type,category,visibility,status,created_at,updated_at) VALUES ('file_pub1','PLATFORM','INTERNAL_PROXY','ref.png','image/png','MEDIA_ASSET','PUBLIC_PLATFORM','ACTIVE',?,?)", [now, now]);
  await aq("INSERT INTO file_assets(id,owner_type,storage_kind,file_name,mime_type,category,visibility,status,created_at,updated_at) VALUES ('file_priv1','USER','INTERNAL_PROXY','private.png','image/png','MEDIA_ASSET','PRIVATE','ACTIVE',?,?)", [now, now]);
  await aq("INSERT INTO course_lesson_materials(id,group_id,title,description,material_type,asset_url,snapshot,sort,created_at,updated_at) VALUES ('box-omni-ref3','mg1','上传素材参考','','GENERATION_BOX',NULL,?,7,?,?)", [JSON.stringify({ box: { modality: 'VIDEO', model: 'omni-video', aspectRatio: '16:9', resolution: '480p', durationSeconds: 5, audio: false }, content: '' }), now, now]);
  const uploadRef = await handleAiGeneration(aiCtx({ projectId: 'proj1', boxId: 'box-omni-ref3', modality: 'VIDEO', prompt: '夜色江面缓缓推移', referenceAssets: [{ type: 'IMAGE', url: '/api/student/file-assets/file_pub1/download' }, { type: 'IMAGE', url: '/api/student/file-assets/file_priv1/download' }] }));
  check(uploadRef?.queued === true, '上传素材作参考应能生成');
  const uploadJob = await arow("SELECT reference_asset_urls FROM generation_jobs WHERE id=?", [uploadRef?.job?.id || '']);
  const uploadRefs = String(uploadJob?.reference_asset_urls || '');
  check(uploadRefs.includes('/api/public/file-assets/file_pub1/download'), `公开素材应升级成公开绝对地址，实际 ${uploadRefs}`);
  check(!uploadRefs.includes('file_priv1'), `非公开素材不该被采用，实际 ${uploadRefs}`);

  // 5.11 视频/音频参考按各自类型展开（MiniMax V2 的 content 项）
  // ⚠️ 音频角色**不再固定**：课包锁成「对口型」（默认）时第一条音频发 `drive_audio`（画面跟着它动、
  //    上游缺省还会把这段音频留在产物里），锁成「声音参考」时才发 `reference_audio`（口径 81）。
  //    两条都钉住；面板/后台那两档的读面在 p109 ⑦ 与 p122 ⑨。
  const typedBody = renderRequestTemplate({ model: '{{model}}', content: [{ type: 'text', text: '{{prompt}}' }, '{{referenceItems}}'] }, { model: 'MiniMax-H3', prompt: '晨光', referenceAssets: [{ type: 'IMAGE', url: 'i1' }, { type: 'VIDEO', url: 'v1' }, { type: 'AUDIO', url: 'a1' }] });
  const roles = (typedBody.content || []).slice(1).map((item) => item.role);
  check(roles.includes('reference_image') && roles.includes('reference_video') && roles.includes('drive_audio'), `默认（对口型）时三种参考角色都应展开，实际 ${JSON.stringify(roles)}`);
  const voiceBody = renderRequestTemplate({ model: '{{model}}', content: [{ type: 'text', text: '{{prompt}}' }, '{{referenceItems}}'] }, { model: 'MiniMax-H3', prompt: '晨光', audioRole: 'VOICE_REFERENCE', referenceAssets: [{ type: 'IMAGE', url: 'i1' }, { type: 'AUDIO', url: 'a1' }] });
  const voiceRoles = (voiceBody.content || []).slice(1).map((item) => item.role);
  check(voiceRoles.includes('reference_audio') && !voiceRoles.includes('drive_audio'), `锁成「声音参考」时音频只发 reference_audio，实际 ${JSON.stringify(voiceRoles)}`);

  // 5.9 全能参考的请求体：content 里按角色展开参考图
  const refTemplate = { model: '{{model}}', content: [{ type: 'text', text: '{{prompt}}' }, '{{referenceItems}}'], duration: '{{durationSecondsNumber}}' };
  const refBody = renderRequestTemplate(refTemplate, { model: 'MiniMax-H3', prompt: '夜色', durationSeconds: 5, referenceAssets: [{ type: 'IMAGE', url: 'mock://asset1' }] });
  check(refBody.content?.[1]?.role === 'reference_image' && refBody.content[1].image_url.url === 'mock://asset1', `全能参考应展开成 reference_image 项，实际 ${JSON.stringify(refBody).slice(0, 160)}`);
  const frameTemplate = { model: '{{model}}', content: [{ type: 'text', text: '{{prompt}}' }, '{{frameItems}}'], duration: '{{durationSecondsNumber}}' };
  const frameBody = renderRequestTemplate(frameTemplate, { model: 'MiniMax-H3', prompt: '夜色', durationSeconds: 5, firstFrameUrl: 'u1' });
  check(frameBody.content?.length === 2 && frameBody.content[1].role === 'first_frame', `只有首帧时应只加首帧项，实际 ${JSON.stringify(frameBody)}`);
  check(typeof frameBody.duration === 'number', 'duration 应是数字（durationSecondsNumber）');

  // 场景 4：平台模态开关关闭时，生成必须在入队前被拦（机构覆盖优先于平台开关）
  await aq("UPDATE platform_modality_settings SET enabled=0 WHERE modality='VIDEO'");
  await expectError(() => handleAiGeneration(aiCtx({ projectId: 'proj1', boxId: 'box-video-1', modality: 'VIDEO', prompt: '夜色江面', sourceAssetUrl: 'mock://asset1' })), 'MODALITY_DISABLED', 'platform modality off');
  await aq("UPDATE platform_modality_settings SET enabled=1 WHERE modality='VIDEO'");
  await aq("INSERT INTO org_capability_overrides(id,org_id,modality,enabled,reason,created_by,created_at,updated_at) VALUES ('ovr1','org1','VIDEO',0,'测试覆盖','stu1',?,?)", [now, now]);
  await expectError(() => handleAiGeneration(aiCtx({ projectId: 'proj1', boxId: 'box-video-1', modality: 'VIDEO', prompt: '夜色江面', sourceAssetUrl: 'mock://asset1' })), 'MODALITY_DISABLED', 'org override off');

  /* ── 场景 6：**入队时解析一次、worker 真正执行时再解析一次**，两次必须一致 ─────────────
     2026-09-21 用户报「视频还是没法参考，完全是两个东西」的真根因就在这两步之间：
     入队把站内地址解析成**绝对地址**（`https://<站点>/api/public/file-assets/<id>/download`）写进 job 记录，
     而 worker 从记录里读出来的正是这个绝对地址 —— 当时 `publicFileAssetUrl` 只认**站内相对地址**
     （正则要求以 `/api/...` 开头），于是第二次解析返回空串 → 首帧被**悄悄丢掉** →
     上游收到纯文本请求 → 出一段与参考无关的作品，而任务成功、日志干净。
     这里复用上面那两个夹具（file_pub1 公开 / file_priv1 私有），把两次解析**都真跑一遍**。 */
  const { resolveFirstFrameUrl } = await import('../apps/server/src/routes/aiGeneration.js');
  const enqueueResolved = await resolveFirstFrameUrl('proj1', '/api/student/file-assets/file_pub1/download');
  check(/^https?:\/\/[^/]+\/api\/public\/file-assets\/file_pub1\/download$/.test(enqueueResolved),
    `入队时：站内地址应解析成公开绝对地址，实际 ${enqueueResolved || '(空)'}`);
  check(await resolveFirstFrameUrl('proj1', enqueueResolved) === enqueueResolved,
    `worker 第二次解析必须与入队一致（不一致=首帧被静默丢掉）：入队=${enqueueResolved || '(空)'} / 执行=${await resolveFirstFrameUrl('proj1', enqueueResolved) || '(空)'}`);
  // 反例：私有素材仍要被拒 —— 「只把公开素材交给上游」那条规矩不能跟着一起放开
  check(await resolveFirstFrameUrl('proj1', 'https://iicili.cyou/api/public/file-assets/file_priv1/download') === '',
    '私有素材仍然不许交给上游（放开绝对地址不能顺手把这条也放开）');
  check(await resolveFirstFrameUrl('proj1', 'https://evil.example/x.png') === '',
    '外部地址仍然解析不出来（只认本项目/本平台素材）');

  /* ── 场景 7：「自动」画幅的翻译（2026-09-21 用户报「生成出来是扁的画面，没有自适应比例」）──────
     学生选「自动」= 不下发比例、用模型默认；而"模型默认"以前被折成列表里的**第一个** 16:9 ——
     连一张 4:3 的图当首帧，上游会把图**硬拉**成 16:9（上游文档：关键帧请求"会执行指定的固定比例"，
     不像官方那样忽略它并自适应）。上游（MiniMax V2）的规矩逐条对应下面四个断言：
       关键帧请求可传 adaptive 读首帧图比例；纯文生必须填固定比例；参考请求显式传 adaptive/auto 会报错。 */
  const { generationOptionsFor } = await import('../apps/server/src/routes/aiGeneration.js');
  const ratioChannel = {
    id: 'ch-ratio', provider: 'custom', model: 'MiniMax-H3', endpoint: 'https://api.example.com/v1',
    modelRequestTemplates: {
      'MiniMax-H3': { model: '{{model}}', content: [{ type: 'text', text: '{{prompt}}' }, '{{frameItems}}', '{{referenceItems}}'], duration: '{{durationSecondsNumber}}', resolution: '{{resolution}}', ratio: '{{aspectRatio}}' },
    },
    modelCapabilities: {
      'MiniMax-H3': { inputModes: ['TEXT', 'FIRST_FRAME', 'FIRST_LAST_FRAME', 'OMNI_REFERENCE'], aspectRatios: ['16:9', '4:3', '1:1'], resolutions: ['480P'], durations: [5], audio: true },
    },
  };
  const ratioPolicy = { channels: [ratioChannel], modalityChannels: { VIDEO: 'ch-ratio' } };
  const ratioSelection = { channelId: 'ch-ratio', model: 'MiniMax-H3' };
  const ratioOptions = async (extra) => await generationOptionsFor({ context: {}, modality: 'VIDEO', policy: ratioPolicy, selection: ratioSelection, box: {}, ...extra });
  const autoWithFrame = await ratioOptions({ firstFrameUrl: 'https://example.test/a.jpg', studentOptions: { aspectRatio: 'auto' } });
  check('「自动」+ 首帧 → 发 adaptive（读首帧图比例，不再把图硬拉成 16:9）',
    autoWithFrame.aspectRatio === 'adaptive', JSON.stringify(autoWithFrame));
  const autoText = await ratioOptions({ studentOptions: { aspectRatio: 'auto' } });
  check('「自动」+ 纯文生 → 用模型第一个比例（上游要求纯文本必填比例）',
    autoText.aspectRatio === '16:9', JSON.stringify(autoText));
  const autoRefs = await ratioOptions({ referenceAssets: [{ type: 'IMAGE', url: 'https://example.test/b.png' }], studentOptions: { aspectRatio: 'auto' } });
  check('「自动」+ 全能参考 → 固定比例（上游：参考请求显式传 adaptive/auto 会报错）',
    autoRefs.aspectRatio === '16:9' && autoRefs.referenceAssets?.length === 1, JSON.stringify(autoRefs));
  const explicitRatio = await ratioOptions({ firstFrameUrl: 'https://example.test/a.jpg', studentOptions: { aspectRatio: '4:3' } });
  check('学生明确挑了比例 → 原样发，不被上面的自动逻辑吃掉',
    explicitRatio.aspectRatio === '4:3', JSON.stringify(explicitRatio));
  // 形状不同的上游（比例放在 metadata 里那套）不许被翻成 adaptive —— 那是别家的语义
  const otherShape = await generationOptionsFor({
    context: {}, modality: 'VIDEO', selection: { channelId: 'ch-i2v', model: 'hailuo-h3-i2v' }, box: {},
    policy: { channels: [{ id: 'ch-i2v', model: 'hailuo-h3-i2v', requestTemplates: {}, modelCapabilities: { 'hailuo-h3-i2v': { inputModes: ['FIRST_FRAME'], aspectRatios: ['16:9'], resolutions: ['768P'], durations: [5] } } }], modalityChannels: { VIDEO: 'ch-i2v' } },
    firstFrameUrl: 'https://example.test/a.jpg', studentOptions: { aspectRatio: 'auto' },
  });
  check('别的上游/别代模型（比例在 metadata 里、模板没有顶层 ratio）仍用固定比例，不替它做决定',
    otherShape.aspectRatio === '16:9', JSON.stringify(otherShape));

  /* ── 场景 8：课包锁定的「生成方式」（用户 2026-09-21：文生/图生/首尾帧/全能参考是完全不一样的概念，
     不能靠连了几条线去推 —— 连 2 张图也可能要全能参考）───────────────────────────────
     锁定的方式必须：① 决定请求里连过来的素材算什么（首帧/尾帧/参考）② 传给上游的 roles 要对得上
     ③ 与锁定方式冲突的连线当场报错（画布上也会挡，这里是服务端兜底）。 */
  const lockBox = (inputMode) => ({ id: 'box-lock', title: '锁定方式的框体', modality: 'VIDEO', model: 'MiniMax-H3', aspectRatio: '', resolution: '', durationSeconds: null, audio: null, inputMode });
  const lockOptions = async (extra) => await generationOptionsFor({ context: {}, modality: 'VIDEO', policy: ratioPolicy, selection: ratioSelection, box: lockBox(extra.locked), ...extra });
  // ① 锁成全能参考 + 学生连了 2 张图（客户端会按首帧/尾帧传上来）→ 仍然全部当**参考**发
  const lockedOmni = await lockOptions({ locked: 'OMNI_REFERENCE', firstFrameUrl: 'https://example.test/a.jpg', lastFrameUrl: 'https://example.test/b.jpg' });
  check('锁成「全能参考」时，连过来的图一律当参考发（不是首帧/尾帧）',
    !lockedOmni.firstFrameUrl && !lockedOmni.lastFrameUrl
    && JSON.stringify(lockedOmni.referenceAssets) === JSON.stringify([{ type: 'IMAGE', url: 'https://example.test/a.jpg' }, { type: 'IMAGE', url: 'https://example.test/b.jpg' }]),
    JSON.stringify(lockedOmni));
  // ② 没锁的框体维持原样：连 2 张图仍然是能当帧就当帧（首帧+尾帧）
  const unlockedFrames = await lockOptions({ locked: '', firstFrameUrl: 'https://example.test/a.jpg', lastFrameUrl: 'https://example.test/b.jpg' });
  check('没锁的框体维持原行为（连 2 张图 = 首帧+尾帧），别把默认情形一起改了',
    unlockedFrames.firstFrameUrl === 'https://example.test/a.jpg' && unlockedFrames.lastFrameUrl === 'https://example.test/b.jpg' && !unlockedFrames.referenceAssets,
    JSON.stringify(unlockedFrames));
  // ③ 锁成文生视频：不许带画面（客户端已经不给连，这里是兜底）
  let lockedTextError = null;
  try { await lockOptions({ locked: 'TEXT', firstFrameUrl: 'https://example.test/a.jpg' }); } catch (error) { lockedTextError = error; }
  check('锁成「文生视频」时连了图 → 当场拒绝（文案说清是这个框体的要求）',
    lockedTextError?.code === 'GENERATION_FIRST_FRAME_UNSUPPORTED' && /文生视频/.test(String(lockedTextError?.message || '')),
    String(lockedTextError?.message || '(没报错)'));
  // ④ 锁成图生视频：第二张图（尾帧）不允许
  let lockedI2vError = null;
  try { await lockOptions({ locked: 'FIRST_FRAME', firstFrameUrl: 'https://example.test/a.jpg', lastFrameUrl: 'https://example.test/b.jpg' }); } catch (error) { lockedI2vError = error; }
  check('锁成「图生视频」时给两张图 → 当场拒绝（图生视频只连 1 张）',
    lockedI2vError?.code === 'GENERATION_LAST_FRAME_UNSUPPORTED' && /图生视频/.test(String(lockedI2vError?.message || '')),
    String(lockedI2vError?.message || '(没报错)'));
  // ⑤ 锁成首尾帧：只有首帧也能生成（模型支持首尾帧，尾帧可选）
  const lockedFirstLast = await lockOptions({ locked: 'FIRST_LAST_FRAME', firstFrameUrl: 'https://example.test/a.jpg' });
  check('锁成「首尾帧」时只连 1 张也能生成（尾帧可选），首帧照常发',
    lockedFirstLast.firstFrameUrl === 'https://example.test/a.jpg' && lockedFirstLast.inputModes?.length === 1 && lockedFirstLast.inputModes[0] === 'FIRST_LAST_FRAME',
    JSON.stringify(lockedFirstLast));
  // ⑥ 锁定的方式要能被上游看见：请求体里角色必须与锁定方式一致（首帧 role / 参考 role）
  const lockedOmniTemplate = requestTemplateFor(ratioChannel, 'VIDEO', { model: 'MiniMax-H3', withReferences: true });
  const lockedOmniBody = renderRequestTemplate(lockedOmniTemplate, { model: 'MiniMax-H3', prompt: '动起来', durationSeconds: 5, resolution: '480P', aspectRatio: '16:9', referenceAssets: lockedOmni.referenceAssets });
  check('锁成全能参考时，请求体里是 reference_image（不是 first_frame）—— 上游据此才走参考模式',
    lockedOmniBody.content?.some((item) => item.role === 'reference_image') && !lockedOmniBody.content?.some((item) => item.role === 'first_frame'),
    JSON.stringify(lockedOmniBody.content));
  // ⑦ 「文生视频 / 全能参考（自动）」：没连线→TEXT；连了东西→OMNI_REFERENCE（首帧/尾帧永不参与）
  const autoNoInput = await lockOptions({ locked: 'TEXT_OR_OMNI' });
  check('自动模式没连线 → 走文生视频（inputModes=TEXT，不带任何参考/画面）',
    JSON.stringify(autoNoInput.inputModes) === JSON.stringify(['TEXT'])
    && autoNoInput.lockedInputMode === 'TEXT'
    && !autoNoInput.firstFrameUrl && !autoNoInput.lastFrameUrl
    && !(autoNoInput.referenceAssets || []).length,
    JSON.stringify(autoNoInput));
  const autoWithRef = await lockOptions({ locked: 'TEXT_OR_OMNI', referenceAssets: [{ type: 'IMAGE', url: 'https://example.test/a.jpg' }] });
  check('自动模式连了东西 → 走全能参考（inputModes=OMNI_REFERENCE，素材进 referenceAssets）',
    JSON.stringify(autoWithRef.inputModes) === JSON.stringify(['OMNI_REFERENCE'])
    && autoWithRef.lockedInputMode === 'OMNI_REFERENCE'
    && JSON.stringify(autoWithRef.referenceAssets) === JSON.stringify([{ type: 'IMAGE', url: 'https://example.test/a.jpg' }]),
    JSON.stringify(autoWithRef));
  const autoFramesAsRefs = await lockOptions({ locked: 'TEXT_OR_OMNI', firstFrameUrl: 'https://example.test/a.jpg', lastFrameUrl: 'https://example.test/b.jpg' });
  check('自动模式从首帧/尾帧槽连过来的东西也一律当参考（永不当首帧/尾帧）',
    !autoFramesAsRefs.firstFrameUrl && !autoFramesAsRefs.lastFrameUrl
    && JSON.stringify(autoFramesAsRefs.referenceAssets) === JSON.stringify([{ type: 'IMAGE', url: 'https://example.test/a.jpg' }, { type: 'IMAGE', url: 'https://example.test/b.jpg' }]),
    JSON.stringify(autoFramesAsRefs));

  if (failures.length) throw new Error(failures.join('; '));
  console.log('P11 video first-frame guard passed');
} finally {
  // 临时目录留给 OS 清理；不触碰任何项目/生产数据。
}
// ⚠️ 必须显式退出：这条守卫在**进程内**直接调服务端模块（不起 HTTP 服务），生成 worker / 定时器
//    会把事件循环留在打开状态 —— 用例跑完、日志也打过了，进程却不自己结束（冒烟里表现为 180s 超时）。
process.exit(0);
