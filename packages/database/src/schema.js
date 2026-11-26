import { AsyncLocalStorage } from 'node:async_hooks';
// 纯函数（json/parseJson/hashPassword/id/nowIso/formatOrgCode）统一放 shared.js：
// mysql 驱动下也要能用，而本文件在被 import 的那一刻就会跑 2600 行建表，不能被它们拖进来。
import { json, parseJson, hashPassword, id, nowIso, formatOrgCode, nextOrgCodeFrom } from './shared.js';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const dataDir = process.env.PLATFORM_DATA_DIR || path.resolve(__dirname, '../../../data');
export const databasePath = process.env.PLATFORM_DB_PATH || path.join(dataDir, 'platform.db');
fs.mkdirSync(path.dirname(databasePath), { recursive: true });
export const db = new DatabaseSync(databasePath);

/**
 * 关掉这个 SQLite 句柄（**只给「进程快结束、要删临时库」的场景**）。
 * 为什么需要：Windows 上**打开着的文件删不掉** —— 夹具改成走数据层之后，临时库被这个句柄
 * 一直握着，脚本末尾 rm(temp) 会报 EBUSY: resource busy or locked（2026-09-24 实测，17 个脚本）。
 * ⚠️ 关掉之后这个进程**不能再查库**（会抛 database is closed）—— 只在清理前调，别在中间调。
 */
export function closeDb() {
  try { db.close(); } catch { /* 已经关了就算了 */ }
}
// ⚠️ busy_timeout 必须**排在第一条会抢锁的语句之前**：SQLite 默认是 0（不等待）。
// 而下面第一句 `PRAGMA journal_mode = WAL` 就要取写锁 —— 两个进程同时起来（重启时旧进程还没退、
// 新进程已经在跑迁移；或守卫「本进程写库 + 同时 spawn 服务」）时，那一句就会抛
// `database is locked`（errcode 5）并**崩在启动路径上**。
// 2026-09-18 定位过一次，但当时把它写在了 WAL 之后 —— 等于**最危险的那一句仍然裸奔**：
// 晚些时候全量守卫里又是一次「几秒内失败、单跑全过」，堆栈正好指向 schema.js:12（就是 WAL 那句）。
// 所以顺序不能动：busy_timeout → journal_mode → 其余。
// 光有 WAL 也不够：WAL 只让读写不互阻，写与写仍要排队，排队的前提就是这个超时。
db.exec('PRAGMA busy_timeout = 5000');
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
// 同批还有一处：本文件里的写事务从 `BEGIN` 改成 `BEGIN IMMEDIATE` —— 延迟事务在「已读后要写」时
// 会撞上 SQLite 的死锁检测、**绕过 busy_timeout 直接返回 BUSY**，IMMEDIATE 则在开头就取写锁。

const SCHEMA = `
CREATE TABLE IF NOT EXISTS platform_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  platform_name TEXT NOT NULL DEFAULT '灵动ai学院兼容平台',
  ai_provider_policy TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS website_contents (
  content_key TEXT PRIMARY KEY,
  draft_content TEXT NOT NULL DEFAULT '{}',
  published_content TEXT,
  draft_version INTEGER NOT NULL DEFAULT 1,
  published_version INTEGER,
  updated_by TEXT,
  published_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_at TEXT,
  FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (published_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS website_content_revisions (
  id TEXT PRIMARY KEY,
  content_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  content TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('PUBLISH','ROLLBACK')),
  changed_by TEXT,
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(content_key, version),
  FOREIGN KEY (content_key) REFERENCES website_contents(content_key) ON DELETE CASCADE,
  FOREIGN KEY (changed_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_website_content_revisions_key_created
  ON website_content_revisions(content_key, created_at DESC);

CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'TRIAL' CHECK (status IN ('TRIAL','ACTIVE','FROZEN','DISABLED','EXPIRED')),
  contract_start_at TEXT NOT NULL,
  contract_expires_at TEXT NOT NULL,
  is_trial INTEGER NOT NULL DEFAULT 1,
  base_teacher_seats INTEGER NOT NULL DEFAULT 3,
  purchased_teacher_seats INTEGER NOT NULL DEFAULT 0,
  contact TEXT NOT NULL DEFAULT '{}',
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_organizations_name ON organizations(name);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  login TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('SUPER_ADMIN','ORG_ADMIN','TEACHER','STUDENT')),
  permissions TEXT NOT NULL DEFAULT '[]',
  password_hash TEXT NOT NULL,
  phone TEXT,
  phone_verified_at TEXT,
  must_bind_phone INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISABLED')),
  expires_at TEXT,
  student_usage_scope TEXT CHECK (student_usage_scope IN ('FOLLOW_CLASS','HOME_PRACTICE')),
  billing_package_id TEXT,
  monthly_credit_allowance INTEGER NOT NULL DEFAULT 0,
  monthly_bonus_credits INTEGER NOT NULL DEFAULT 0,
  month_period_boost_credits INTEGER NOT NULL DEFAULT 0,
  used_credits_this_period INTEGER NOT NULL DEFAULT 0,
  period_start_at TEXT,
  period_reset_at TEXT,
  magic_stones INTEGER NOT NULL DEFAULT 0,
  avatar_key TEXT CHECK (avatar_key IS NULL OR avatar_key IN ('star','rocket','cat','fox','robot','panda','owl','whale')),
  -- 个人主页的专属 token（2026-09-27）：每个学生一个，公开主页地址 /u/<home_token> 用它。
  -- 建号时生成，存量学生由一次性回填补上（见 ensureHomeToken）；NULL 表示还没生成。
  home_token TEXT,
  -- 学生自己上传的头像图（2026-09-27 用户口径「学生可以自行修改照片」）：
  -- 存 file_assets 的 id（那张图以 PUBLIC_PLATFORM 可见性上传，公开读口才放行），
  -- 展示地址由服务端拼 /api/public/file-assets/<id>/download。
  -- ⚠️ 这段 SQL 在**模板字符串**里 —— 注释里别写反引号（写了会把字符串提前闭合，2026-09-27 踩过两次）。
  -- 与 avatar_key（8 个预设键）**并存**：有这张图就用图，没有才退回预设、再退回首字圆形。
  avatar_asset_id TEXT,
  guardian_name TEXT,
  guardian_phone TEXT,
  guardian_relationship TEXT CHECK (guardian_relationship IS NULL OR guardian_relationship IN ('PARENT','GRANDPARENT','OTHER_GUARDIAN')),
  guardian_consented_at TEXT,
  privacy_showcase_anonymous INTEGER NOT NULL DEFAULT 1,
  privacy_allow_feature INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE RESTRICT
);


CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  org_id TEXT,
  client_type TEXT NOT NULL DEFAULT 'web',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  superseded_at TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS org_billing_accounts (
  org_id TEXT PRIMARY KEY,
  credit_balance INTEGER NOT NULL DEFAULT 0,
  frozen_credits INTEGER NOT NULL DEFAULT 0,
  total_credits_in INTEGER NOT NULL DEFAULT 0,
  total_credits_spent INTEGER NOT NULL DEFAULT 0,
  currency_paid_total_fen INTEGER NOT NULL DEFAULT 0,
  hackathon_reward_credits INTEGER NOT NULL DEFAULT 0,
  updated_version INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS credit_entries (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('IN','OUT')),
  type TEXT NOT NULL,
  credits INTEGER NOT NULL CHECK (credits > 0),
  balance_after INTEGER NOT NULL,
  modality TEXT,
  model TEXT,
  upstream_cost_fen INTEGER,
  pricing_snapshot TEXT,
  user_id TEXT,
  class_session_id TEXT,
  project_id TEXT,
  work_id TEXT,
  related_order_id TEXT,
  related_submission_id TEXT,
  status TEXT NOT NULL DEFAULT 'EFFECTIVE' CHECK (status IN ('EFFECTIVE','VOIDED')),
  reversal_of TEXT,
  reason TEXT,
  actor_id TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_credit_entries_org_created ON credit_entries(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_credit_entries_session ON credit_entries(class_session_id);

CREATE TABLE IF NOT EXISTS billing_packages (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  price_fen INTEGER NOT NULL DEFAULT 0,
  monthly_credits INTEGER NOT NULL DEFAULT 0,
  bonus_credits INTEGER NOT NULL DEFAULT 0,
  duration_days INTEGER NOT NULL DEFAULT 30,
  allow_image INTEGER NOT NULL DEFAULT 1,
  allow_music INTEGER NOT NULL DEFAULT 1,
  allow_video INTEGER NOT NULL DEFAULT 0,
  allow_podcast INTEGER NOT NULL DEFAULT 0,
  allow_dubbing INTEGER NOT NULL DEFAULT 0,
  student_seats INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISABLED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_packages_org_name ON billing_packages(org_id, name);

-- 学生套餐开通单仅记录机构线下履约，不承诺或模拟在线支付、自动续费。
CREATE TABLE IF NOT EXISTS student_enrollments (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  package_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACTIVE','SUSPENDED','VOIDED','EXPIRED')),
  payment_status TEXT NOT NULL DEFAULT 'UNRECORDED' CHECK (payment_status IN ('UNRECORDED','RECORDED','WAIVED')),
  price_fen INTEGER NOT NULL DEFAULT 0,
  package_snapshot TEXT NOT NULL DEFAULT '{}',
  starts_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  activated_at TEXT,
  suspended_at TEXT,
  voided_at TEXT,
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT,
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (package_id) REFERENCES billing_packages(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_student_enrollments_org_status_expires ON student_enrollments(org_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_student_enrollments_student_created ON student_enrollments(student_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_student_enrollments_active_student ON student_enrollments(student_id) WHERE status='ACTIVE';

CREATE TABLE IF NOT EXISTS student_enrollment_events (
  id TEXT PRIMARY KEY,
  enrollment_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  before_status TEXT,
  after_status TEXT,
  data TEXT NOT NULL DEFAULT '{}',
  actor_id TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (enrollment_id) REFERENCES student_enrollments(id) ON DELETE CASCADE,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_student_enrollment_events_enrollment_created ON student_enrollment_events(enrollment_id, created_at DESC);

CREATE TABLE IF NOT EXISTS course_series (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  cover_image_url TEXT,
  price_fen INTEGER NOT NULL DEFAULT 0,
  validity_days INTEGER NOT NULL DEFAULT 365,
  estimated_credits_per_person INTEGER NOT NULL DEFAULT 0,
  grade_range TEXT NOT NULL DEFAULT '',
  owner_type TEXT NOT NULL DEFAULT 'PLATFORM' CHECK (owner_type IN ('PLATFORM','ORG')),
  org_id TEXT,
  visibility TEXT NOT NULL DEFAULT 'PUBLIC' CHECK (visibility IN ('PUBLIC','PRIVATE')),
  version TEXT NOT NULL DEFAULT '1.0',
  sort INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PUBLISHED' CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
  marketplace_status TEXT NOT NULL DEFAULT 'NONE',
  marketplace_reward_credits INTEGER NOT NULL DEFAULT 0,
  difficulty_level INTEGER CHECK (difficulty_level BETWEEN 1 AND 5),
  age_range_min INTEGER,
  age_range_max INTEGER,
  tags TEXT NOT NULL DEFAULT '[]',
  delivery_mode TEXT NOT NULL DEFAULT 'CANVAS' CHECK (delivery_mode IN ('CANVAS','VIBECODING')),
  -- 课包类型（2026-09-24 用户口径）：NORMAL 普通课包 / EXPERIENCE 体验课包。
  -- ⚠️ 这是**独立字段**：不要拿机构试用（organizations.is_trial）、也不要靠标题/标签猜。
  -- 体验课包的差异只有三条（其余机制与普通课包完全相同，见 services/courseGrants.js）：
  --   ① 只能包含 1 节未归档课时；② 可以重复分给同一个学生、未使用的次数**可以预先累积**；
  --   ③ 每场课堂**正常结束且该学生有有效 AI 产出**时核销 1 次（无产出不扣、解散不扣）。
  series_type TEXT NOT NULL DEFAULT 'NORMAL' CHECK (series_type IN ('NORMAL','EXPERIENCE')),
  -- 是否计入「普通课」次数池子（2026-11-10 用户口径）：
  --   · 1 = 计入：S1/S2/S3 这类平台普通课，共用同一份次数，节数也算进「普通课（N 节）」；
  --   · 0 = 不计入：成人/商家等独立课程，**不占 48 节、不进池子**，授权与核销落在自己的系列上。
  -- 只有 series_type='NORMAL' 才有意义；体验课包恒按 0 处理（它本来就不进普通课池子）。
  include_in_normal_pool INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_course_series_platform_title ON course_series(title) WHERE owner_type = 'PLATFORM';


CREATE TABLE IF NOT EXISTS course_lessons (
  id TEXT PRIMARY KEY,
  series_id TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'PUBLISHED' CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
  duration_minutes INTEGER NOT NULL DEFAULT 45,
  prompt_pack_asset_id TEXT,
  outcome_pack_asset_id TEXT,
  lesson_content TEXT NOT NULL DEFAULT '',
  delivery_mode TEXT NOT NULL DEFAULT 'CANVAS' CHECK (delivery_mode IN ('CANVAS','VIBECODING')),
  classroom_config TEXT NOT NULL DEFAULT '{}',
  canvas_template_snapshot TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (series_id) REFERENCES course_series(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_course_lessons_series_sort ON course_lessons(series_id, sort);

CREATE TABLE IF NOT EXISTS course_lesson_material_groups (
  id TEXT PRIMARY KEY,
  lesson_id TEXT NOT NULL,
  title TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (lesson_id) REFERENCES course_lessons(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_lesson_material_groups_lesson ON course_lesson_material_groups(lesson_id, sort);

CREATE TABLE IF NOT EXISTS course_lesson_materials (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  material_type TEXT NOT NULL DEFAULT 'NOTE',
  asset_url TEXT,
  snapshot TEXT NOT NULL DEFAULT '{}',
  sort INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (group_id) REFERENCES course_lesson_material_groups(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_lesson_materials_group ON course_lesson_materials(group_id, sort);

CREATE TABLE IF NOT EXISTS course_lesson_capabilities (
  lesson_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (lesson_id, capability),
  FOREIGN KEY (lesson_id) REFERENCES course_lessons(id) ON DELETE CASCADE
);

-- 教学素材（教师备课资料，不进入学生画布）
CREATE TABLE IF NOT EXISTS course_lesson_teaching_groups (
  id TEXT PRIMARY KEY,
  lesson_id TEXT NOT NULL,
  title TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (lesson_id) REFERENCES course_lessons(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_lesson_teaching_groups_lesson ON course_lesson_teaching_groups(lesson_id, sort);

CREATE TABLE IF NOT EXISTS course_lesson_teaching_assets (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  asset_type TEXT NOT NULL DEFAULT 'FILE',
  asset_url TEXT,
  file_asset_id TEXT,
  sort INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (group_id) REFERENCES course_lesson_teaching_groups(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_lesson_teaching_assets_group ON course_lesson_teaching_assets(group_id, sort);

CREATE TABLE IF NOT EXISTS course_assignments (
  id TEXT PRIMARY KEY,
  series_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REVOKED')),
  assigned_by TEXT,
  assigned_at TEXT NOT NULL,
  expires_at TEXT,
  FOREIGN KEY (series_id) REFERENCES course_series(id) ON DELETE CASCADE,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_course_assignments_unique ON course_assignments(series_id, org_id);


-- ⚠️ 历史表（2026-09-13 批次 D：班级彻底退场，只剩课堂）。
-- classes / class_members / class_curriculum_items 这三张表保留但不再被业务读写：
--   · 建表语句留着，是为了老库能平滑打开、历史数据可查（用户口径：删代码不删表）；
--   · 「教什么、谁来上、谁在名单里」现在全部落在 class_sessions + session_students 上；
--   · 旧 /api/org/classes/* 接口已下线，教师数据范围也从班级改成了课堂（见 p69 守卫）。
-- 别在这些表上再加逻辑 —— 加了也不会有任何数据写进来。
CREATE TABLE IF NOT EXISTS classes (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  name TEXT NOT NULL,
  teacher_id TEXT,
  usage_mode TEXT NOT NULL DEFAULT 'CLASS_ONLY' CHECK (usage_mode IN ('CLASS_ONLY','ALWAYS_AVAILABLE')),
  default_series_id TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ARCHIVED')),
  current_session_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (teacher_id) REFERENCES users(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_classes_org_active_name ON classes(org_id, name) WHERE status = 'ACTIVE';

CREATE TABLE IF NOT EXISTS class_members (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'STUDENT' CHECK (role IN ('STUDENT','TEACHER','ORG_ADMIN')),
  joined_at TEXT NOT NULL,
  removed_at TEXT,
  FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_class_members_unique ON class_members(class_id, user_id) WHERE removed_at IS NULL;

CREATE TABLE IF NOT EXISTS class_curriculum_items (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL,
  lesson_id TEXT NOT NULL,
  sort INTEGER NOT NULL,
  source_series_id TEXT NOT NULL,
  added_at TEXT NOT NULL,
  FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
  FOREIGN KEY (lesson_id) REFERENCES course_lessons(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_curriculum_class_lesson ON class_curriculum_items(class_id, lesson_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_curriculum_class_sort ON class_curriculum_items(class_id, sort);

-- 2026-09-13（课堂成为主对象）：class_sessions 就是「课堂」，自带课包/课时/负责老师，班级退场后它独立存在。
-- 四态：PENDING（待上课，已创建未开始）/ ACTIVE（上课中）/ ENDED（已结束）/ DISSOLVED（已解散）。
--
-- ⚠️ 学生算力额度（2026-09-18 用户口径，两次更正后的最终口径：6 套收敛成 1 套**按钱的**，
--    且这一套**只观测、不真拦**。原话：「学生算力额度的设置目前都是不真拦，都是给我们内部看的。」
--    见 docs/operations/平台AI与CU配置-重梳理-20260918.md 的 Phase 6）：
--      · student_cost_cap_fen（分）= **唯一保留的那一套，且只是观测分母**：
--        每名学生在这场课堂上的**上游成本**观测值（依据 compute_attempts.upstream_cost_fen）
--        与它比大小，只用于老师端/平台端看数；**NULL = 不设观测上限**（照样记账、照样统计）。
--        **它不拦任何一次调用** —— 没有任何代码路径会因为达到它而拒绝生成
--        （见 services/sessionCostCap.js，enforced 恒 false）。
--      · student_call_cap（次）= **已退役**（2026-09-18）。它数的是**次数不是钱**，
--        已在代码里删除拦截与回显；这一列**不删**（老库有数据），也**不再被读写**。
--      · session_credit_cap / consumed_credits_total = 更早的积分时代遗留，同样只留列不读写。
CREATE TABLE IF NOT EXISTS class_sessions (
  id TEXT PRIMARY KEY,
  title TEXT,
  org_id TEXT,
  class_id TEXT,
  series_id TEXT,
  lesson_id TEXT,
  teacher_id TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACTIVE','ENDED','DISSOLVED')),
  delivery_mode TEXT NOT NULL DEFAULT 'CANVAS',
  session_credit_cap INTEGER,
  consumed_credits_total INTEGER NOT NULL DEFAULT 0,
  ai_paused INTEGER NOT NULL DEFAULT 0,
  student_call_cap INTEGER,
  allow_text INTEGER NOT NULL DEFAULT 1,
  allow_image INTEGER NOT NULL DEFAULT 1,
  allow_music INTEGER NOT NULL DEFAULT 1,
  allow_video INTEGER NOT NULL DEFAULT 0,
  allow_podcast INTEGER NOT NULL DEFAULT 0,
  allow_dubbing INTEGER NOT NULL DEFAULT 0,
  started_by TEXT,
  started_at TEXT,
  ended_by TEXT,
  ended_at TEXT,
  ended_reason TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY (lesson_id) REFERENCES course_lessons(id) ON DELETE SET NULL,
  FOREIGN KEY (teacher_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS student_projects (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL,
  org_id TEXT,
  class_id TEXT,
  course_lesson_id TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SUBMITTED','GRADED','ARCHIVED')),
  canvas_snapshot TEXT NOT NULL DEFAULT '{"nodes":[],"edges":[],"viewport":{"x":0,"y":0,"zoom":1}}',
  latest_version INTEGER NOT NULL DEFAULT 1,
  last_saved_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  deleted_at TEXT,
  -- 上一次提交成功时的**产出指纹**（见 packages/shared/src/canvasOutput.js）。
  -- 增量提交的判据：相对它还有"新的产出"才能再提交一次；提交后画布**不锁**（继续做剩下的任务）。
  -- ⚠️ 故意**可空、不带 DEFAULT**：MySQL 的 TEXT/BLOB 不允许字面默认值，而两侧结构必须长得一样
  --    （本机测试库的 DDL 由这份 SQLite DDL 生成、生产 RDS 是照着它建的）。读取处一律按空串处理。
  last_submitted_output_signature TEXT,
  FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_projects_student_updated ON student_projects(student_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_projects_student_status_updated ON student_projects(student_id, org_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_projects_org_updated ON student_projects(org_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_projects_work_data_scope ON student_projects(org_id, class_id, course_lesson_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS learning_tasks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  class_id TEXT NOT NULL,
  lesson_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  due_at TEXT,
  status TEXT NOT NULL DEFAULT 'PUBLISHED' CHECK (status IN ('DRAFT','PUBLISHED','CLOSED')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
  FOREIGN KEY (lesson_id) REFERENCES course_lessons(id) ON DELETE SET NULL,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_learning_tasks_class_due ON learning_tasks(class_id, status, due_at);
  CREATE TABLE IF NOT EXISTS learning_task_progress (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    student_id TEXT NOT NULL,
    org_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'NOT_STARTED' CHECK (status IN ('NOT_STARTED','IN_PROGRESS','SUBMITTED','COMPLETED','OVERDUE')),
    started_at TEXT,
    submitted_at TEXT,
    completed_at TEXT,
    teacher_feedback TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(task_id, student_id),
    FOREIGN KEY (task_id) REFERENCES learning_tasks(id) ON DELETE CASCADE,
    FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_learning_task_progress_student ON learning_task_progress(student_id, org_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_learning_task_progress_task ON learning_task_progress(task_id, status);
  CREATE TABLE IF NOT EXISTS learning_task_submissions (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    student_id TEXT NOT NULL,
    org_id TEXT NOT NULL,
    round INTEGER NOT NULL,
    project_id TEXT,
    project_snapshot TEXT,
    student_note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','APPROVED','REJECTED')),
    score INTEGER CHECK (score IS NULL OR (score BETWEEN 0 AND 100)),
    feedback TEXT NOT NULL DEFAULT '',
    viewed_at TEXT,
    viewed_by TEXT,
    reviewed_at TEXT,
    reviewed_by TEXT,
    submitted_at TEXT NOT NULL,
    FOREIGN KEY (task_id) REFERENCES learning_tasks(id) ON DELETE CASCADE,
    FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE,
    FOREIGN KEY (project_id) REFERENCES student_projects(id) ON DELETE SET NULL,
    UNIQUE(task_id, student_id, round)
  );
  CREATE INDEX IF NOT EXISTS idx_learning_task_submissions_task_status ON learning_task_submissions(task_id, status, submitted_at DESC);
  CREATE INDEX IF NOT EXISTS idx_learning_task_submissions_student ON learning_task_submissions(student_id, submitted_at DESC);

CREATE TABLE IF NOT EXISTS student_lesson_progress (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  lesson_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'NOT_STARTED' CHECK (status IN ('NOT_STARTED','IN_PROGRESS','COMPLETED')),
  started_at TEXT,
  completed_at TEXT,
  last_accessed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (lesson_id) REFERENCES course_lessons(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_student_lesson_progress_unique ON student_lesson_progress(student_id, lesson_id);
CREATE INDEX IF NOT EXISTS idx_student_lesson_progress_student ON student_lesson_progress(student_id, org_id, updated_at DESC);


CREATE TABLE IF NOT EXISTS project_snapshots (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  label TEXT,
  canvas_snapshot TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES student_projects(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_snapshot_version ON project_snapshots(project_id, version);

CREATE TABLE IF NOT EXISTS works (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  org_id TEXT,
  class_id TEXT,
  course_lesson_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  canvas_snapshot TEXT NOT NULL,
  -- 系统在课堂结束时自动提交（学生没点「提交作品」）。只用于给老师/学生看来源；
  -- 2026-11-03 用户口径「学生作品不存在版权」：自动提交**视为已同意展示**，
  -- 即使 copyright_confirmed_at 为空，平台也可以发布到作品广场。
  auto_submitted INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','PUBLISHED')),
  teacher_comment TEXT,
  reviewed_by TEXT,
  reviewed_at TEXT,
  copyright_confirmed_at TEXT,
  copyright_confirmed_by TEXT,
  featured_at TEXT,
  featured_by TEXT,
  featured_reason TEXT,
  submitted_at TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES student_projects(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_works_org_submitted ON works(org_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_works_work_data_scope ON works(org_id, class_id, course_lesson_id, submitted_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_works_project_unique ON works(project_id);

CREATE TABLE IF NOT EXISTS work_reports (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  reporter_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('INAPPROPRIATE','COPYRIGHT','PRIVACY','OTHER')),
  details TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','RESOLVED','DISMISSED')),
  handled_by TEXT,
  handled_at TEXT,
  resolution TEXT,
  action_taken TEXT NOT NULL DEFAULT 'NONE' CHECK (action_taken IN ('NONE','UNPUBLISH')),
  created_at TEXT NOT NULL,
  FOREIGN KEY (work_id) REFERENCES works(id) ON DELETE CASCADE,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (reporter_id) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (handled_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_work_reports_org_status_created ON work_reports(org_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_work_reports_work_created ON work_reports(work_id, created_at DESC);

CREATE TABLE IF NOT EXISTS work_annotations (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  node_id TEXT,
  content TEXT NOT NULL,
  author_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT,
  FOREIGN KEY (work_id) REFERENCES works(id) ON DELETE CASCADE,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (author_id) REFERENCES users(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_work_annotations_work_created ON work_annotations(work_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_work_annotations_org_created ON work_annotations(org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS work_submissions (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  org_id TEXT,
  round INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  canvas_snapshot TEXT NOT NULL,
  snapshot_version INTEGER NOT NULL,
  submitted_at TEXT NOT NULL,
  reviewed_at TEXT,
  review_status TEXT,
  review_comment TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (work_id) REFERENCES works(id) ON DELETE CASCADE,
  FOREIGN KEY (project_id) REFERENCES student_projects(id) ON DELETE CASCADE,
  FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_work_submissions_work_round ON work_submissions(work_id, round DESC);
CREATE INDEX IF NOT EXISTS idx_work_submissions_student_created ON work_submissions(student_id, created_at DESC);

CREATE TABLE IF NOT EXISTS work_feedback_reads (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  annotation_id TEXT,
  submission_round INTEGER NOT NULL DEFAULT 0,
  read_at TEXT NOT NULL,
  FOREIGN KEY (work_id) REFERENCES works(id) ON DELETE CASCADE,
  FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (annotation_id) REFERENCES work_annotations(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_work_feedback_reads_annotation ON work_feedback_reads(annotation_id) WHERE annotation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_work_feedback_reads_work ON work_feedback_reads(work_id, student_id, read_at DESC);

-- 「学生主页」侧的作品分享码（2026-09-30 用户口径）：
--   ⭐ 口径：**只服务学生主页，与作品广场完全解耦** —— 广场那套 works.share_token 只在"公开到广场"
--      时才发（绑审核/上下架）；这里的码是"想分享就分享"，**扫它不改变任何公开状态**。
--   ⭐ 粒度 = **一件产出物**（一节课出了 1 张图 + 1 段视频 → 两枚码，各自独立分享）。
--   ⚠️ 码是**不透明**的（shs_ + 随机）：**不带学生主页 token** —— 免得"分享一件"等于把整个主页交出去。
--   piece_key 存"那一件的稳定标识"：画布 media:<fileId|url>、VibeCoding artifact:<文件名>；
--   打开时按它去**最新那一版**内容里找 → 学生再交一版，旧码自动指向最新内容
--   （用户口径：「不存在重做的说法，提交了作品就是最新的」）。
--   ⚠️ 一个 (学生, 作品, 那一件) 只留一枚码（唯一索引）→ 重复点分享给的是同一枚，QR 不会满天飞。
CREATE TABLE IF NOT EXISTS work_share_links (
  code TEXT PRIMARY KEY,
  student_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('CANVAS','VIBECODING')),
  work_id TEXT NOT NULL,
  piece_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_work_share_links_unique ON work_share_links(student_id, source, work_id, piece_key);
CREATE INDEX IF NOT EXISTS idx_work_share_links_student ON work_share_links(student_id, created_at DESC);

CREATE TABLE IF NOT EXISTS work_publish_requests (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  org_id TEXT,
  round INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','WITHDRAWN')),
  reason TEXT NOT NULL DEFAULT '',
  requested_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT,
  resolution TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (work_id) REFERENCES works(id) ON DELETE CASCADE,
  FOREIGN KEY (project_id) REFERENCES student_projects(id) ON DELETE CASCADE,
  FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (resolved_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_work_publish_requests_work ON work_publish_requests(work_id, requested_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_work_publish_requests_open ON work_publish_requests(work_id) WHERE status='PENDING';

CREATE TABLE IF NOT EXISTS usage_records (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  class_session_id TEXT,
  project_id TEXT,
  generation_job_id TEXT,
  work_id TEXT,
  modality TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT 'local-p0',
  credits_charged INTEGER NOT NULL CHECK (credits_charged >= 0),
  -- input/output_tokens 未采集：上游图片/视频接口不返回 token 用量，报表已不再读取这两个字段
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  -- ⭐ 2026-09-29（客户端对账口径，用户口径「要做」）：上游 prompt caching 的**命中/未命中**拆分。
  --    ⚠️ 它是 input_tokens 的**拆分**（hit + miss ≈ input），对账时**别把 hit 再加到 input 上**。
  --    ⚠️ 客户端契约里那第三套命名 prompt_tokens_details.cached_tokens 与 prompt_cache_hit_tokens
  --    是**同一个数**（平台从同一个上游字段映射出去），所以只存这一列、不重复存第三列；
  --    total_tokens 是派生的（input+output），也不存。
  cache_hit_tokens INTEGER NOT NULL DEFAULT 0,
  cache_miss_tokens INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'SUCCESS' CHECK (status IN ('SUCCESS','FAILED','BLOCKED')),
  fail_code TEXT,
  pricing_snapshot TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_usage_org_created ON usage_records(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_work_data_project_created ON usage_records(org_id, project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_user_created ON usage_records(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS generation_jobs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  modality TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('QUEUED','RUNNING','SUCCEEDED','FAILED')),
  credits_charged INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  retry_of_job_id TEXT,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (project_id) REFERENCES student_projects(id) ON DELETE CASCADE,
  FOREIGN KEY (retry_of_job_id) REFERENCES generation_jobs(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_generation_jobs_project_created ON generation_jobs(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_generation_jobs_org_created ON generation_jobs(org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS media_assets (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  modality TEXT NOT NULL,
  label TEXT NOT NULL,
  mime_type TEXT,
  asset_url TEXT NOT NULL,
  preview_url TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  FOREIGN KEY (job_id) REFERENCES generation_jobs(id) ON DELETE CASCADE,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (project_id) REFERENCES student_projects(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_media_assets_project_created ON media_assets(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('PLATFORM','ORG')),
  org_id TEXT,
  sender_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'NOTICE' CHECK (kind IN ('NOTICE','ANNOUNCEMENT','REMINDER')),
  target_url TEXT,
  audience TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','PUBLISHED','RECALLED')),
  publish_at TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_notifications_scope_status ON notifications(scope_type, org_id, status, publish_at, created_at DESC);

CREATE TABLE IF NOT EXISTS notification_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'NOTICE' CHECK (kind IN ('NOTICE','ANNOUNCEMENT','REMINDER')),
  target_url TEXT,
  audience TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISABLED')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_notification_templates_status_updated ON notification_templates(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS notification_recipients (
  id TEXT PRIMARY KEY,
  notification_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  event_key TEXT,
  delivery_status TEXT NOT NULL DEFAULT 'DELIVERED' CHECK (delivery_status IN ('PENDING','DELIVERED','FAILED')),
  delivered_at TEXT,
  read_at TEXT,
  failure_code TEXT,
  failure_reason TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 3,
  ignored INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  FOREIGN KEY (notification_id) REFERENCES notifications(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_recipient_unique ON notification_recipients(notification_id, user_id);
CREATE INDEX IF NOT EXISTS idx_notification_recipient_user_read ON notification_recipients(user_id, read_at, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notification_recipient_event_key ON notification_recipients(event_key, user_id);
CREATE INDEX IF NOT EXISTS idx_notification_recipient_failed ON notification_recipients(user_id, delivery_status, ignored) WHERE delivery_status='FAILED';

CREATE TABLE IF NOT EXISTS notification_events (
  id TEXT PRIMARY KEY,
  event_key TEXT NOT NULL,
  event_type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  org_id TEXT,
  audience TEXT NOT NULL DEFAULT '{}',
  target_url TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DELIVERED','SUPPRESSED','FAILED')),
  suppressed_at TEXT,
  suppress_reason TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE SET NULL,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_events_key ON notification_events(event_key);
CREATE INDEX IF NOT EXISTS idx_notification_events_status ON notification_events(status, created_at DESC);

CREATE TABLE IF NOT EXISTS notification_dispatch_jobs (
  id TEXT PRIMARY KEY,
  recipient_id TEXT NOT NULL,
  notification_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  event_key TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','IN_PROGRESS','FAILED','DEAD_LETTER','SUCCEEDED')),
  next_run_at TEXT NOT NULL,
  last_error_code TEXT,
  last_error_message TEXT,
  locked_by TEXT,
  locked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (recipient_id) REFERENCES notification_recipients(id) ON DELETE CASCADE,
  FOREIGN KEY (notification_id) REFERENCES notifications(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_ndj_status_next_run ON notification_dispatch_jobs(status, next_run_at ASC);
CREATE INDEX IF NOT EXISTS idx_ndj_recipient ON notification_dispatch_jobs(recipient_id);
CREATE INDEX IF NOT EXISTS idx_ndj_notification ON notification_dispatch_jobs(notification_id);
CREATE INDEX IF NOT EXISTS idx_ndj_user ON notification_dispatch_jobs(user_id);

CREATE TABLE IF NOT EXISTS promo_materials (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'GENERAL',
  mime_type TEXT,
  resource_url TEXT,
  cover_url TEXT,
  visibility TEXT NOT NULL DEFAULT 'ALL_ORGS' CHECK (visibility IN ('ALL_ORGS','ASSIGNED_ORGS')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISABLED')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_promo_materials_status_created ON promo_materials(status, created_at DESC);

CREATE TABLE IF NOT EXISTS promo_material_assignments (
  id TEXT PRIMARY KEY,
  material_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (material_id) REFERENCES promo_materials(id) ON DELETE CASCADE,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_promo_material_assignment_unique ON promo_material_assignments(material_id, org_id);

CREATE TABLE IF NOT EXISTS promo_material_events (
  id TEXT PRIMARY KEY,
  material_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('VIEW','USE','DOWNLOAD')),
  created_at TEXT NOT NULL,
  FOREIGN KEY (material_id) REFERENCES promo_materials(id) ON DELETE CASCADE,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_promo_material_events_material_created ON promo_material_events(material_id, created_at DESC);

CREATE TABLE IF NOT EXISTS recharge_orders (
  id TEXT PRIMARY KEY,
  order_no TEXT NOT NULL UNIQUE,
  org_id TEXT NOT NULL,
  package_id TEXT,
  amount_fen INTEGER NOT NULL,
  credits INTEGER NOT NULL,
  bonus_credits INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PAID','CANCELLED','REFUNDED','INVOICED')),
  paid_at TEXT,
  invoice_status TEXT NOT NULL DEFAULT 'NONE',
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_recharge_orders_org_created ON recharge_orders(org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  actor_id TEXT,
  actor_role TEXT,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  request_method TEXT,
  request_path TEXT,
  before_data TEXT,
  after_data TEXT,
  ip TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_org_created ON audit_logs(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor_created ON audit_logs(actor_id, created_at DESC);

CREATE TABLE IF NOT EXISTS account_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  org_id TEXT,
  type TEXT NOT NULL CHECK (type IN ('DELETION','DATA_EXPORT')),
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED')),
  requested_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT,
  resolution TEXT,
  export_payload TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE RESTRICT,
  FOREIGN KEY (resolved_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_account_requests_user_status ON account_requests(user_id, status, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_account_requests_org_status ON account_requests(org_id, status, requested_at DESC);

CREATE TABLE IF NOT EXISTS legal_consents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  org_id TEXT,
  consent_type TEXT NOT NULL CHECK (consent_type IN ('TERMS','PRIVACY','MINORS')),
  version TEXT NOT NULL,
  consented_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'STUDENT_ACCOUNT',
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE RESTRICT,
  UNIQUE (user_id, consent_type, version)
);
CREATE INDEX IF NOT EXISTS idx_legal_consents_user_type ON legal_consents(user_id, consent_type, consented_at DESC);

-- P5-W11：仅保存获得选择同意后的、最小化的匿名官网事件；不保存 IP、User-Agent、姓名、电话或原始 URL 查询参数。
CREATE TABLE IF NOT EXISTS analytics_events (
  id TEXT PRIMARY KEY,
  anonymous_id TEXT NOT NULL,
  event_name TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '/',
  metadata TEXT NOT NULL DEFAULT '{}',
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_analytics_events_created ON analytics_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_analytics_events_name_created ON analytics_events(event_name, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_analytics_events_anon_created ON analytics_events(anonymous_id, created_at DESC);

CREATE TABLE IF NOT EXISTS help_feedback (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  org_id TEXT,
  category TEXT NOT NULL CHECK (category IN ('ACCOUNT','CANVAS','AI','COURSE','CLIENT','DATA','OTHER')),
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  contact TEXT,
  status TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','IN_PROGRESS','RESOLVED','CLOSED')),
  submitted_at TEXT NOT NULL,
  handled_by TEXT,
  handled_at TEXT,
  resolution TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE SET NULL,
  FOREIGN KEY (handled_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_help_feedback_org_status ON help_feedback(org_id, status, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_help_feedback_user ON help_feedback(user_id, submitted_at DESC);

-- 桌面客户端反馈：只供平台后台接收，与机构 help_feedback 完全隔离。
-- id 由 (user_id, idempotency_key) 稳定哈希生成，主键本身承担幂等约束。
CREATE TABLE IF NOT EXISTS client_feedback (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  org_id TEXT,
  idempotency_key TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('bug','usage','feature','performance')),
  severity TEXT,
  module TEXT,
  contact TEXT,
  environment TEXT NOT NULL,
  device_mid TEXT,
  status TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','IN_PROGRESS','RESOLVED','CLOSED')),
  resolution TEXT,
  handled_by TEXT,
  handled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE SET NULL,
  FOREIGN KEY (handled_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_client_feedback_status_time ON client_feedback(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_client_feedback_user_time ON client_feedback(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS client_feedback_attachments (
  id TEXT PRIMARY KEY,
  feedback_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('log','image','other')),
  filename TEXT NOT NULL,
  mime_type TEXT,
  file_size INTEGER,
  created_at TEXT NOT NULL,
  FOREIGN KEY (feedback_id) REFERENCES client_feedback(id) ON DELETE CASCADE,
  FOREIGN KEY (file_id) REFERENCES file_assets(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_client_feedback_attachments_feedback ON client_feedback_attachments(feedback_id, created_at DESC);

CREATE TABLE IF NOT EXISTS client_feedback_messages (
  id TEXT PRIMARY KEY,
  feedback_id TEXT NOT NULL,
  sender_type TEXT NOT NULL CHECK (sender_type IN ('USER','PLATFORM')),
  sender_user_id TEXT,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (feedback_id) REFERENCES client_feedback(id) ON DELETE CASCADE,
  FOREIGN KEY (sender_user_id) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_client_feedback_messages_feedback ON client_feedback_messages(feedback_id, created_at ASC);

-- 学生「AI答题」题库（2026-11）。
-- ⚠️ 这是**独立业务域**：不要把它并进 course_series / course_lessons。
--    现有课包受「机构授权 + 课堂名单 + 老师开课」门禁，答题是随时可做的自练习；
--    两者语义相反，混用会把 canStart / 完课统计 / 课堂名单一起拖下水。
--
-- 平台上传一套题库，所有 STUDENT 账号可见（无机构分配、无学生授权）。
-- 答案只在服务端：学生取题接口不下发 answer/explanation，提交后才返回。
CREATE TABLE IF NOT EXISTS quiz_packages (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  cover_image_url TEXT,
  owner_type TEXT NOT NULL DEFAULT 'PLATFORM' CHECK (owner_type IN ('PLATFORM','ORG')),
  org_id TEXT,
  status TEXT NOT NULL DEFAULT 'PUBLISHED' CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
  level_count INTEGER NOT NULL DEFAULT 0,
  question_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  published_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_quiz_packages_status ON quiz_packages(status, created_at DESC);

-- 答题分类（2026-11）：后台可增删改；level 通过 category_id 归到分类。
-- 兼容旧数据：product_line 仍是分类名的副本，导入/改名时两边一起写。
CREATE TABLE IF NOT EXISTS quiz_categories (
  id TEXT PRIMARY KEY,
  package_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (package_id) REFERENCES quiz_packages(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_quiz_categories_name ON quiz_categories(package_id, name);
CREATE INDEX IF NOT EXISTS idx_quiz_categories_sort ON quiz_categories(package_id, sort);

CREATE TABLE IF NOT EXISTS quiz_levels (
  id TEXT PRIMARY KEY,
  package_id TEXT NOT NULL,
  unit_code TEXT NOT NULL,
  product_line TEXT NOT NULL DEFAULT '',
  category_id TEXT,
  title TEXT NOT NULL,
  knowledge_point TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'PUBLISHED' CHECK (status IN ('PUBLISHED','ARCHIVED')),
  question_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (package_id) REFERENCES quiz_packages(id) ON DELETE CASCADE,
  FOREIGN KEY (category_id) REFERENCES quiz_categories(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_quiz_levels_unit ON quiz_levels(package_id, unit_code);
CREATE INDEX IF NOT EXISTS idx_quiz_levels_package_sort ON quiz_levels(package_id, sort);
CREATE INDEX IF NOT EXISTS idx_quiz_levels_category ON quiz_levels(category_id);

CREATE TABLE IF NOT EXISTS quiz_questions (
  id TEXT PRIMARY KEY,
  package_id TEXT NOT NULL,
  level_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('SINGLE','MULTIPLE','JUDGE','FILL')),
  stem TEXT NOT NULL,
  options TEXT NOT NULL DEFAULT '[]',
  answer TEXT NOT NULL,
  explanation TEXT NOT NULL DEFAULT '',
  knowledge_point TEXT NOT NULL DEFAULT '',
  source_paper TEXT NOT NULL DEFAULT '',
  score INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'PUBLISHED' CHECK (status IN ('PUBLISHED','ARCHIVED')),
  -- 导入幂等键：sha1(unit_code|type|归一化题干)。改动题干会生成新题，旧题归档不硬删。
  content_hash TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (package_id) REFERENCES quiz_packages(id) ON DELETE CASCADE,
  FOREIGN KEY (level_id) REFERENCES quiz_levels(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_quiz_questions_hash ON quiz_questions(level_id, content_hash);
CREATE INDEX IF NOT EXISTS idx_quiz_questions_level_sort ON quiz_questions(level_id, sort);
CREATE INDEX IF NOT EXISTS idx_quiz_questions_package_status ON quiz_questions(package_id, status);

CREATE TABLE IF NOT EXISTS quiz_attempts (
  id TEXT PRIMARY KEY,
  package_id TEXT NOT NULL,
  level_id TEXT,
  student_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'SEQUENTIAL' CHECK (mode IN ('SEQUENTIAL','WRONG')),
  status TEXT NOT NULL DEFAULT 'IN_PROGRESS' CHECK (status IN ('IN_PROGRESS','COMPLETED','ABANDONED')),
  -- 本次练习的题目顺序（JSON 数组）。错题重做的集合在开始时固定，避免中途错题本变化。
  question_ids TEXT NOT NULL DEFAULT '[]',
  total_count INTEGER NOT NULL DEFAULT 0,
  answered_count INTEGER NOT NULL DEFAULT 0,
  correct_count INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  last_activity_at TEXT NOT NULL,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (package_id) REFERENCES quiz_packages(id) ON DELETE CASCADE,
  FOREIGN KEY (level_id) REFERENCES quiz_levels(id) ON DELETE SET NULL,
  FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_quiz_attempts_student_level ON quiz_attempts(student_id, level_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_quiz_attempts_student_package ON quiz_attempts(student_id, package_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS quiz_attempt_answers (
  id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  answer TEXT NOT NULL DEFAULT '{}',
  is_correct INTEGER NOT NULL DEFAULT 0,
  score INTEGER NOT NULL DEFAULT 0,
  -- 作答时的题目快照（题干/选项/答案/解析）：后台改题不篡改历史。
  question_snapshot TEXT NOT NULL DEFAULT '{}',
  answered_at TEXT NOT NULL,
  FOREIGN KEY (attempt_id) REFERENCES quiz_attempts(id) ON DELETE CASCADE,
  FOREIGN KEY (question_id) REFERENCES quiz_questions(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_quiz_attempt_answers_unique ON quiz_attempt_answers(attempt_id, question_id);

CREATE TABLE IF NOT EXISTS quiz_question_progress (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  package_id TEXT NOT NULL,
  level_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  last_answer TEXT NOT NULL DEFAULT '{}',
  -- 0/1：最近一次是否答对。错题本 = last_correct=0；重做答对后自动移出。
  last_correct INTEGER NOT NULL DEFAULT 0,
  answered_count INTEGER NOT NULL DEFAULT 0,
  correct_count INTEGER NOT NULL DEFAULT 0,
  wrong_count INTEGER NOT NULL DEFAULT 0,
  last_answered_at TEXT NOT NULL,
  mastered_at TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (package_id) REFERENCES quiz_packages(id) ON DELETE CASCADE,
  FOREIGN KEY (level_id) REFERENCES quiz_levels(id) ON DELETE CASCADE,
  FOREIGN KEY (question_id) REFERENCES quiz_questions(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_quiz_question_progress_unique ON quiz_question_progress(student_id, question_id);
CREATE INDEX IF NOT EXISTS idx_quiz_question_progress_wrong ON quiz_question_progress(student_id, package_id, last_correct);
CREATE INDEX IF NOT EXISTS idx_quiz_question_progress_level ON quiz_question_progress(student_id, level_id);

CREATE TABLE IF NOT EXISTS quiz_level_progress (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  package_id TEXT NOT NULL,
  level_id TEXT NOT NULL,
  answered_count INTEGER NOT NULL DEFAULT 0,
  correct_count INTEGER NOT NULL DEFAULT 0,
  total_count INTEGER NOT NULL DEFAULT 0,
  last_attempt_id TEXT,
  last_question_id TEXT,
  status TEXT NOT NULL DEFAULT 'NOT_STARTED' CHECK (status IN ('NOT_STARTED','IN_PROGRESS','COMPLETED')),
  completed_at TEXT,
  last_answered_at TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (package_id) REFERENCES quiz_packages(id) ON DELETE CASCADE,
  FOREIGN KEY (level_id) REFERENCES quiz_levels(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_quiz_level_progress_unique ON quiz_level_progress(student_id, level_id);
CREATE INDEX IF NOT EXISTS idx_quiz_level_progress_package ON quiz_level_progress(student_id, package_id, updated_at DESC);

-- 统一文件元数据与访问授权（P4-C04）
CREATE TABLE IF NOT EXISTS file_assets (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('PLATFORM','ORG','USER','SYSTEM')),
  owner_org_id TEXT,
  owner_user_id TEXT,
  storage_kind TEXT NOT NULL DEFAULT 'EXTERNAL_URL' CHECK (storage_kind IN ('EXTERNAL_URL','INTERNAL_PROXY','PENDING')),
  storage_url TEXT,
  storage_key TEXT,
  proxy_route TEXT,
  public_path TEXT,
  file_name TEXT NOT NULL,
  mime_type TEXT,
  file_size INTEGER,
  checksum TEXT,
  category TEXT NOT NULL DEFAULT 'GENERAL' CHECK (category IN ('PROMO_MATERIAL','PROMO_COVER','CLIENT_INSTALLER','MEDIA_ASSET','GENERAL')),
  visibility TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE','ORG','ASSIGNED_ORGS','PUBLIC_PLATFORM','PUBLIC_RELEASE')),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACTIVE','DISABLED','REMOVED')),
  review_status TEXT NOT NULL DEFAULT 'NOT_REQUIRED' CHECK (review_status IN ('NOT_REQUIRED','PENDING','APPROVED','REJECTED')),
  expires_at TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (owner_org_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_file_assets_owner ON file_assets(owner_type, owner_org_id, owner_user_id, status);
CREATE INDEX IF NOT EXISTS idx_file_assets_category_status ON file_assets(category, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_file_assets_visibility ON file_assets(visibility, status);
CREATE INDEX IF NOT EXISTS idx_file_assets_storage_url ON file_assets(storage_url);
CREATE UNIQUE INDEX IF NOT EXISTS idx_file_assets_storage_key ON file_assets(storage_key) WHERE storage_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS file_access_grants (
  id TEXT PRIMARY KEY,
  file_id TEXT NOT NULL,
  grant_type TEXT NOT NULL CHECK (grant_type IN ('ORG','ROLE','USER','PUBLIC')),
  org_id TEXT,
  user_id TEXT,
  role TEXT,
  permission TEXT NOT NULL DEFAULT 'READ' CHECK (permission IN ('READ','DOWNLOAD')),
  granted_by TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (file_id) REFERENCES file_assets(id) ON DELETE CASCADE,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (granted_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_file_access_grants_file ON file_access_grants(file_id, grant_type);
CREATE INDEX IF NOT EXISTS idx_file_access_grants_org ON file_access_grants(org_id) WHERE org_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_file_access_grants_user ON file_access_grants(user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_file_access_grants_role ON file_access_grants(role) WHERE role IS NOT NULL;

CREATE TABLE IF NOT EXISTS platform_modality_settings (
  id          TEXT    NOT NULL PRIMARY KEY,
  modality    TEXT    NOT NULL UNIQUE,
  enabled     INTEGER NOT NULL DEFAULT 1,
  display_name TEXT   NOT NULL,
  description TEXT    NOT NULL DEFAULT '',
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_alert_thresholds (
  id           TEXT    NOT NULL PRIMARY KEY,
  alert_type   TEXT    NOT NULL UNIQUE,
  threshold    INTEGER NOT NULL,
  notify_email TEXT    NOT NULL DEFAULT '',
  enabled      INTEGER NOT NULL DEFAULT 1,
  note         TEXT    NOT NULL DEFAULT '',
  created_at   TEXT    NOT NULL,
  updated_at   TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS org_capability_overrides (
  id          TEXT    NOT NULL PRIMARY KEY,
  org_id      TEXT    NOT NULL,
  modality    TEXT    NOT NULL,
  enabled     INTEGER NOT NULL,
  reason      TEXT    NOT NULL DEFAULT '',
  created_by  TEXT    NOT NULL,
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_org_cap_overrides_org_mod
  ON org_capability_overrides(org_id, modality);

CREATE TABLE IF NOT EXISTS platform_config_change_logs (
  id           TEXT    NOT NULL PRIMARY KEY,
  config_type  TEXT    NOT NULL,
  record_id    TEXT    NOT NULL,
  field_name   TEXT    NOT NULL,
  old_value    TEXT    NOT NULL DEFAULT '',
  new_value    TEXT    NOT NULL,
  changed_by   TEXT    NOT NULL,
  reason       TEXT    NOT NULL DEFAULT '',
  created_at   TEXT    NOT NULL
);

-- 招生军师（/junshi/）的机构画像（2026-10-15）。
-- owner_key = org:<机构id>（同机构的人共享一份）或 user:<用户id>（平台侧无机构的账号，便于自己试）。
-- ⚠️ 为什么主键不用 org_id：平台侧账号可能没有机构，那种行 org_id 为 NULL —— 主键放它上面存不进去。
-- ⚠️ 内容按分组整体存 JSON（画像字段以后大概率还会加），不做逐字段列：它没有需要按列检索的查询。
-- ⚠️⚠️ 这段只在 **sqlite 驱动**下执行；生产是 RDS(MySQL)，建表必须手工跑
--    deploy/production/migrate/27-junshi-profiles-mysql.sql —— 漏了的话页面能开、参考数据接口全 200，
--    只有「保存机构画像」会 500（Table 'aild_admin.junshi_profiles' doesn't exist）。
--    （注意：本注释在 SCHEMA 模板字符串**内部**，别在这里写反引号 —— 会把字符串截断，
--      build-production.sh 的 node --check 会拦下，2026-10-15 已踩过一次。）
CREATE TABLE IF NOT EXISTS junshi_profiles (
  owner_key   TEXT NOT NULL PRIMARY KEY,
  org_id      TEXT,
  content     TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);

-- 招生军师（/junshi/）的会话与消息（2026-10-15，机构级）。
-- 为什么要有：对话原来只活在前端内存/localStorage —— 换设备就看不到、刷新还可能断在中间。
-- 机构级产品必须服务端存：同一机构的同事能接上下文、历史可查、也才有用量统计的基础。
-- owner_key 与 junshi_profiles 同一套口径：org:<机构id> / user:<用户id> / anon:<匿名会话id>
--   （匿名也能存，只是不跨设备 —— 让没登录的人也能刷新不丢）。
CREATE TABLE IF NOT EXISTS junshi_conversations (
  id            TEXT NOT NULL PRIMARY KEY,
  owner_key     TEXT NOT NULL,
  org_id        TEXT,
  expert_id     TEXT NOT NULL,
  title         TEXT NOT NULL DEFAULT '',
  message_count INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_conv_owner ON junshi_conversations(owner_key, expert_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_junshi_conv_org ON junshi_conversations(org_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS junshi_messages (
  id              TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  role            TEXT NOT NULL,
  content         TEXT NOT NULL,
  citations       TEXT,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_msg_conv ON junshi_messages(conversation_id, created_at);

-- 招生军师 · 内容工作台（2026-10-24，机构级）。
-- 复用 junshi_profiles 的 owner_key 口径：org:<机构id> / user:<用户id>。
-- 生产 MySQL 必须手工执行 deploy/production/migrate/29-junshi-workbench-mysql.sql。
CREATE TABLE IF NOT EXISTS junshi_workbench_profiles (
  owner_key   TEXT NOT NULL PRIMARY KEY,
  org_id      TEXT,
  content     TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS junshi_workbench_messages (
  id          TEXT NOT NULL PRIMARY KEY,
  owner_key   TEXT NOT NULL,
  org_id      TEXT,
  role        TEXT NOT NULL,
  content     TEXT NOT NULL,
  citations   TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_msg_owner ON junshi_workbench_messages(owner_key, created_at);
-- 十六期：聊天消息可以挂一份制作方案（对齐原版 plan_ids → 「查看制作方案」入口）。
-- plan_id 补列在 SCHEMA 执行之后做（SQLite 的 ALTER 不能写进建表 SQL 字符串）。

CREATE TABLE IF NOT EXISTS junshi_workbench_copy_drafts (
  id          TEXT NOT NULL PRIMARY KEY,
  owner_key   TEXT NOT NULL,
  org_id      TEXT,
  topic       TEXT NOT NULL DEFAULT '',
  style       TEXT NOT NULL DEFAULT '',
  content     TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_copy_owner ON junshi_workbench_copy_drafts(owner_key, created_at DESC);

-- 十四期：采集助手采集「自己已发布的作品」（2026-10-25）。
-- 与文案草稿的截图回填分表：自己作品是持续同步的公开数据，不能混进草稿列表，
-- 否则会挤占草稿名额、删草稿还会把复盘数据一起删掉。
-- 唯一键 owner_key + aweme_id：同一作品重复上报只更新数据，不新增行。
CREATE TABLE IF NOT EXISTS junshi_workbench_published_works (
  id            TEXT NOT NULL PRIMARY KEY,
  owner_key     TEXT NOT NULL,
  org_id        TEXT,
  account_id    TEXT NOT NULL DEFAULT 'default',
  aweme_id      TEXT NOT NULL,
  title         TEXT NOT NULL DEFAULT '',
  cover_url     TEXT NOT NULL DEFAULT '',
  share_url     TEXT NOT NULL DEFAULT '',
  play_url      TEXT NOT NULL DEFAULT '',
  duration_ms   INTEGER NOT NULL DEFAULT 0,
  plays         INTEGER NOT NULL DEFAULT 0,
  likes         INTEGER NOT NULL DEFAULT 0,
  comments      INTEGER NOT NULL DEFAULT 0,
  shares        INTEGER NOT NULL DEFAULT 0,
  saves         INTEGER NOT NULL DEFAULT 0,
  published_at  TEXT NOT NULL DEFAULT '',
  collected_at  TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_junshi_wb_pub_aweme ON junshi_workbench_published_works(owner_key, aweme_id);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_pub_owner ON junshi_workbench_published_works(owner_key, account_id, published_at DESC);

-- 十七期：数据复盘「截图回填」独立留存（2026-10-25）。
-- 文案草稿页删除后，截图回填不能继续依赖 copy_drafts（草稿可能永远不再新增）。
-- stats 与五期同口径；历史 copy_drafts.stats 仍合并展示，不迁移、不删除。
CREATE TABLE IF NOT EXISTS junshi_workbench_review_snapshots (
  id          TEXT NOT NULL PRIMARY KEY,
  owner_key   TEXT NOT NULL,
  org_id      TEXT,
  account_id  TEXT NOT NULL DEFAULT 'default',
  topic       TEXT NOT NULL DEFAULT '',
  asset_id    TEXT,
  stats       TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_review_owner ON junshi_workbench_review_snapshots(owner_key, account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS junshi_workbench_video_projects (
  id             TEXT NOT NULL PRIMARY KEY,
  owner_key      TEXT NOT NULL,
  org_id         TEXT,
  title          TEXT NOT NULL DEFAULT '',
  brief          TEXT NOT NULL DEFAULT '',
  reference_text TEXT NOT NULL DEFAULT '',
  mode           TEXT NOT NULL DEFAULT '原创',
  script         TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'draft',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_video_owner ON junshi_workbench_video_projects(owner_key, created_at DESC);

CREATE TABLE IF NOT EXISTS junshi_workbench_assets (
  id              TEXT NOT NULL PRIMARY KEY,
  owner_key       TEXT NOT NULL,
  org_id          TEXT,
  file_name       TEXT NOT NULL,
  storage_key     TEXT NOT NULL,
  storage_backend TEXT NOT NULL DEFAULT 'local',
  mime_type       TEXT NOT NULL DEFAULT '',
  kind            TEXT NOT NULL DEFAULT 'file',
  file_size       INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_asset_owner ON junshi_workbench_assets(owner_key, created_at DESC);

CREATE TABLE IF NOT EXISTS junshi_workbench_refs (
  id          TEXT NOT NULL PRIMARY KEY,
  owner_key   TEXT NOT NULL,
  org_id      TEXT,
  name        TEXT NOT NULL DEFAULT '',
  url         TEXT NOT NULL DEFAULT '',
  notes       TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_ref_owner ON junshi_workbench_refs(owner_key, created_at DESC);

CREATE TABLE IF NOT EXISTS junshi_workbench_jobs (
  id          TEXT NOT NULL PRIMARY KEY,
  owner_key   TEXT NOT NULL,
  org_id      TEXT,
  kind        TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'running',
  detail      TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_job_owner ON junshi_workbench_jobs(owner_key, created_at DESC);

-- 内容工作台二期（2026-10-24）：多账号 + 素材文件夹 + 真实视频渲染。
-- 生产 MySQL 手工执行 deploy/production/migrate/30-junshi-workbench-accounts-mysql.sql。
CREATE TABLE IF NOT EXISTS junshi_workbench_accounts (
  id         TEXT NOT NULL PRIMARY KEY,
  owner_key  TEXT NOT NULL,
  org_id     TEXT,
  name       TEXT NOT NULL,
  platform   TEXT NOT NULL DEFAULT '抖音',
  note       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_junshi_wb_acc_owner_name ON junshi_workbench_accounts(owner_key, name);

-- 档案按账号各存一份。默认账号 id 固定 'default'（隐式行，不进 accounts 表）；
-- 旧 junshi_workbench_profiles 的内容在启动时回填到默认账号一次（见下方补列段）。
CREATE TABLE IF NOT EXISTS junshi_workbench_account_profiles (
  owner_key   TEXT NOT NULL,
  account_id  TEXT NOT NULL DEFAULT 'default',
  org_id      TEXT,
  content     TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (owner_key, account_id)
);

-- 分镜/口播提交真实视频渲染的任务记录（走平台既有 VIDEO 渠道，异步轮询）。
CREATE TABLE IF NOT EXISTS junshi_workbench_video_renders (
  id               TEXT NOT NULL PRIMARY KEY,
  owner_key        TEXT NOT NULL,
  org_id           TEXT,
  project_id       TEXT,
  account_id       TEXT NOT NULL DEFAULT 'default',
  job_id           TEXT NOT NULL DEFAULT '',
  title            TEXT NOT NULL DEFAULT '',
  prompt           TEXT NOT NULL DEFAULT '',
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  aspect_ratio     TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'running',
  asset_id         TEXT,
  error            TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_render_owner ON junshi_workbench_video_renders(owner_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_render_project ON junshi_workbench_video_renders(project_id, created_at DESC);

-- 引导式创作工作流（今日选题/爆款复刻/热点结合，链路参考原版 XiaoLingDang 的会话状态机）。
-- input/state 存 JSON 文本：input=发起参数，state=阶段间的候选与选择。
CREATE TABLE IF NOT EXISTS junshi_workbench_workflows (
  id         TEXT NOT NULL PRIMARY KEY,
  owner_key  TEXT NOT NULL,
  org_id     TEXT,
  account_id TEXT NOT NULL DEFAULT 'default',
  kind       TEXT NOT NULL,
  stage      TEXT NOT NULL,
  input      TEXT NOT NULL DEFAULT '{}',
  state      TEXT NOT NULL DEFAULT '{}',
  status     TEXT NOT NULL DEFAULT 'active',
  error      TEXT NOT NULL DEFAULT '',
  draft_id   TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_wf_owner ON junshi_workbench_workflows(owner_key, created_at DESC);

-- 长期记忆 + 灵感收藏（kind: memory / inspiration），注入小铃铛对话上下文。
CREATE TABLE IF NOT EXISTS junshi_workbench_memories (
  id         TEXT NOT NULL PRIMARY KEY,
  owner_key  TEXT NOT NULL,
  org_id     TEXT,
  account_id TEXT NOT NULL DEFAULT 'default',
  kind       TEXT NOT NULL DEFAULT 'memory',
  content    TEXT NOT NULL,
  source     TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_mem_owner ON junshi_workbench_memories(owner_key, created_at DESC);

-- 视频转写档案（抖音采集/手动上传 → whisper 带时间码转写；供爆款复刻与同行拆解）。
CREATE TABLE IF NOT EXISTS junshi_workbench_transcripts (
  id               TEXT NOT NULL PRIMARY KEY,
  owner_key        TEXT NOT NULL,
  org_id           TEXT,
  account_id       TEXT NOT NULL DEFAULT 'default',
  asset_id         TEXT,
  source           TEXT NOT NULL DEFAULT 'upload',
  title            TEXT NOT NULL DEFAULT '',
  video_url        TEXT NOT NULL DEFAULT '',
  source_url       TEXT NOT NULL DEFAULT '',
  nickname         TEXT NOT NULL DEFAULT '',
  duration_seconds REAL NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'running',
  error            TEXT NOT NULL DEFAULT '',
  text             TEXT NOT NULL DEFAULT '',
  segments         TEXT NOT NULL DEFAULT '[]',
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_ts_owner ON junshi_workbench_transcripts(owner_key, created_at DESC);

-- 五期：数字人口播（音色克隆 + 对口型）与文案发布数据回填。
-- 音色：doubao-voice-clone 训练出的 speaker_id；口播：TTS + kling-lip-sync 对口型成片。
CREATE TABLE IF NOT EXISTS junshi_workbench_voices (
  id          TEXT NOT NULL PRIMARY KEY,
  owner_key   TEXT NOT NULL,
  org_id      TEXT,
  account_id  TEXT NOT NULL DEFAULT 'default',
  name        TEXT NOT NULL DEFAULT '',
  speaker_id  TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'training',
  error       TEXT NOT NULL DEFAULT '',
  sample_asset_id TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_voice_owner ON junshi_workbench_voices(owner_key, created_at DESC);

-- 一次数字人口播合成：TTS → 人脸识别 → 对口型成片，steps 记录各阶段进度。
CREATE TABLE IF NOT EXISTS junshi_workbench_avatar_runs (
  id             TEXT NOT NULL PRIMARY KEY,
  owner_key      TEXT NOT NULL,
  org_id         TEXT,
  account_id     TEXT NOT NULL DEFAULT 'default',
  voice_id       TEXT,
  speaker_id     TEXT NOT NULL DEFAULT '',
  image_asset_id TEXT,
  text           TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'running',
  error          TEXT NOT NULL DEFAULT '',
  steps          TEXT NOT NULL DEFAULT '[]',
  video_asset_id TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_avatar_owner ON junshi_workbench_avatar_runs(owner_key, created_at DESC);

-- 六期：文案大脑 / 同行研究简报（蒸馏自转写档案，带时间码证据）。
-- kind: copy_brain=文案大脑（供创作流选用）；peer_report=同行研究简报（同行观察页）。
CREATE TABLE IF NOT EXISTS junshi_workbench_brains (
  id          TEXT NOT NULL PRIMARY KEY,
  owner_key   TEXT NOT NULL,
  org_id      TEXT,
  account_id  TEXT NOT NULL DEFAULT 'default',
  kind        TEXT NOT NULL DEFAULT 'copy_brain',
  name        TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'running',
  error       TEXT NOT NULL DEFAULT '',
  profile     TEXT NOT NULL DEFAULT '{}',
  sections    TEXT NOT NULL DEFAULT '[]',
  source_note TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_brain_owner ON junshi_workbench_brains(owner_key, created_at DESC);

-- 七期：视频完整工作台（生成/复刻/自动日更三模式统一任务行，编导稿分镜 JSON 存 director_script）。
-- 对齐原版 XiaoLingDang 的 video_workspace（作者本人授权复刻）。
CREATE TABLE IF NOT EXISTS junshi_workbench_video_works (
  id               TEXT NOT NULL PRIMARY KEY,
  owner_key        TEXT NOT NULL,
  org_id           TEXT,
  account_id       TEXT NOT NULL DEFAULT 'default',
  plan_id          TEXT NOT NULL DEFAULT '',
  production_mode  TEXT NOT NULL DEFAULT 'storyboard',
  talking_head     TEXT NOT NULL DEFAULT '{}',
  avatar_run_id    TEXT,
  auto_host        TEXT NOT NULL DEFAULT '{}',
  mode             TEXT NOT NULL DEFAULT 'generate',
  title            TEXT NOT NULL DEFAULT '',
  type             TEXT NOT NULL DEFAULT 'ecommerce',
  subtype          TEXT NOT NULL DEFAULT '',
  hook_strategy    TEXT NOT NULL DEFAULT 'auto',
  model            TEXT NOT NULL DEFAULT '',
  duration_seconds INTEGER NOT NULL DEFAULT 15,
  resolution       TEXT NOT NULL DEFAULT '',
  ratio            TEXT NOT NULL DEFAULT '9:16',
  brief            TEXT NOT NULL DEFAULT '',
  asset_refs       TEXT NOT NULL DEFAULT '[]',
  status           TEXT NOT NULL DEFAULT 'planning',
  message          TEXT NOT NULL DEFAULT '',
  director_script  TEXT NOT NULL DEFAULT '',
  script_revision  INTEGER NOT NULL DEFAULT 0,
  script_edited    INTEGER NOT NULL DEFAULT 0,
  output_asset_id  TEXT,
  error            TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_vwork_owner ON junshi_workbench_video_works(owner_key, created_at DESC);

-- 内容工作台十九期（2026-10-26）：视频包装与发布包。
-- 一条任务可以有多次包装；前端默认取最新一条。原成片保留，包装产物单独入库。
CREATE TABLE IF NOT EXISTS junshi_workbench_video_packages (
  id               TEXT NOT NULL PRIMARY KEY,
  owner_key        TEXT NOT NULL,
  org_id           TEXT,
  account_id       TEXT NOT NULL DEFAULT 'default',
  work_id          TEXT NOT NULL,
  render_id        TEXT NOT NULL DEFAULT '',
  job_id           TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'running',
  title            TEXT NOT NULL DEFAULT '',
  description      TEXT NOT NULL DEFAULT '',
  tags             TEXT NOT NULL DEFAULT '[]',
  options          TEXT NOT NULL DEFAULT '{}',
  video_asset_id   TEXT,
  cover_asset_id   TEXT,
  srt_asset_id     TEXT,
  zip_asset_id     TEXT,
  error            TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_pkg_owner ON junshi_workbench_video_packages(owner_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_pkg_work ON junshi_workbench_video_packages(work_id, created_at DESC);

-- 七期：音色库（2–15 秒参考音频；与五期数字人克隆音色 junshi_workbench_voices 区分）。
CREATE TABLE IF NOT EXISTS junshi_workbench_voice_samples (
  id               TEXT NOT NULL PRIMARY KEY,
  owner_key        TEXT NOT NULL,
  org_id           TEXT,
  account_id       TEXT NOT NULL DEFAULT 'default',
  name             TEXT NOT NULL DEFAULT '',
  asset_id         TEXT NOT NULL,
  duration_seconds REAL NOT NULL DEFAULT 0,
  use_count        INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_vsample_owner ON junshi_workbench_voice_samples(owner_key, created_at DESC);

-- 八期：内容计划/周期日历（对齐原版 content-cycles，作者本人授权复刻）。
-- slots 整体存 JSON；状态 generating → proposed → confirmed（version 乐观锁）。
CREATE TABLE IF NOT EXISTS junshi_workbench_content_cycles (
  id            TEXT NOT NULL PRIMARY KEY,
  owner_key     TEXT NOT NULL,
  org_id        TEXT,
  account_id    TEXT NOT NULL DEFAULT 'default',
  period        TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'generating',
  version       INTEGER NOT NULL DEFAULT 1,
  content_count INTEGER NOT NULL DEFAULT 0,
  brief         TEXT NOT NULL DEFAULT '',
  distribution  TEXT NOT NULL DEFAULT '{}',
  notice        TEXT NOT NULL DEFAULT '',
  slots         TEXT NOT NULL DEFAULT '[]',
  error         TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_cycle_owner ON junshi_workbench_content_cycles(owner_key, created_at DESC);

-- 十六期：内容方案卡（对齐原版 renderPlans / preflight / submit / export）。
-- 一份方案 = 一条内容的制作说明书；聊天可以自动提炼，也可以手动创建。
-- 确认制作只创建视频任务并生成编导稿；成片渲染仍在视频工作台二次确认（不在这一步扣费）。
CREATE TABLE IF NOT EXISTS junshi_workbench_plans (
  id               TEXT NOT NULL PRIMARY KEY,
  owner_key        TEXT NOT NULL,
  org_id           TEXT,
  account_id       TEXT NOT NULL DEFAULT 'default',
  title            TEXT NOT NULL DEFAULT '',
  objective        TEXT NOT NULL DEFAULT '',
  hook             TEXT NOT NULL DEFAULT '',
  script           TEXT NOT NULL DEFAULT '',
  prompt           TEXT NOT NULL DEFAULT '',
  model            TEXT NOT NULL DEFAULT '',
  duration_seconds INTEGER NOT NULL DEFAULT 15,
  resolution       TEXT NOT NULL DEFAULT '768P',
  ratio            TEXT NOT NULL DEFAULT '9:16',
  generate_audio   INTEGER NOT NULL DEFAULT 1,
  asset_ids        TEXT NOT NULL DEFAULT '[]',
  missing          TEXT NOT NULL DEFAULT '[]',
  rationale        TEXT NOT NULL DEFAULT '',
  publish_date     TEXT NOT NULL DEFAULT '',
  version          INTEGER NOT NULL DEFAULT 1,
  status           TEXT NOT NULL DEFAULT 'draft',
  source           TEXT NOT NULL DEFAULT 'manual',
  chat_message_id  TEXT NOT NULL DEFAULT '',
  video_work_id    TEXT NOT NULL DEFAULT '',
  render_id        TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_plan_owner ON junshi_workbench_plans(owner_key, created_at DESC);

-- 十期：素材分析队列（图片视觉分析；音频沿用四期转写档案）。
-- 队列在服务进程内跑（关页继续，重启丢队由用户重按批量分析兜底）。
CREATE TABLE IF NOT EXISTS junshi_workbench_asset_analyses (
  id          TEXT NOT NULL PRIMARY KEY,
  owner_key   TEXT NOT NULL,
  org_id      TEXT,
  account_id  TEXT NOT NULL DEFAULT 'default',
  asset_id    TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'visual',
  status      TEXT NOT NULL DEFAULT 'queued',
  result      TEXT NOT NULL DEFAULT '{}',
  error       TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_asa_owner ON junshi_workbench_asset_analyses(owner_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_asa_asset ON junshi_workbench_asset_analyses(asset_id);

-- 十一期：同行观察管线（同步任务 + 自动同步设置）。
-- 自动同步默认关闭：每条下载+转写都按次计费，必须机构显式开启。
CREATE TABLE IF NOT EXISTS junshi_workbench_peer_syncs (
  id             TEXT NOT NULL PRIMARY KEY,
  owner_key      TEXT NOT NULL,
  org_id         TEXT,
  ref_id         TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'queued',
  stage          TEXT NOT NULL DEFAULT 'queued',
  target_count   INTEGER NOT NULL DEFAULT 5,
  found_count    INTEGER NOT NULL DEFAULT 0,
  selected_count INTEGER NOT NULL DEFAULT 0,
  done_count     INTEGER NOT NULL DEFAULT 0,
  failed_count   INTEGER NOT NULL DEFAULT 0,
  message        TEXT NOT NULL DEFAULT '',
  filter         TEXT NOT NULL DEFAULT '{}',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_psync_owner ON junshi_workbench_peer_syncs(owner_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_psync_ref ON junshi_workbench_peer_syncs(ref_id);

CREATE TABLE IF NOT EXISTS junshi_workbench_peer_settings (
  owner_key      TEXT NOT NULL PRIMARY KEY,
  auto_enabled   INTEGER NOT NULL DEFAULT 0,
  interval_hours INTEGER NOT NULL DEFAULT 24,
  last_run_at    TEXT,
  next_run_at    TEXT,
  updated_at     TEXT NOT NULL
);

-- 十二期：抖音账号连接（登录态共用：自己的账号 / 同行 / 文案大脑）。
-- cookie 用 AUTH_PEPPER 派生的 AES-256-GCM 加密后存 cookie_enc；status: connected / expired。
CREATE TABLE IF NOT EXISTS junshi_workbench_douyin_sessions (
  owner_key    TEXT NOT NULL PRIMARY KEY,
  cookie_enc   TEXT NOT NULL,
  user_agent   TEXT NOT NULL DEFAULT '',
  nickname     TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'connected',
  error        TEXT NOT NULL DEFAULT '',
  connected_at TEXT NOT NULL,
  last_used_at TEXT,
  updated_at   TEXT NOT NULL
);

-- 十三期：抖音采集助手配对（浏览器扩展 ↔ 机构）。
-- 配对码 10 分钟有效、用完即废；配对成功后扩展拿长期 token（只存哈希）。
CREATE TABLE IF NOT EXISTS junshi_workbench_douyin_pairings (
  code_hash  TEXT NOT NULL PRIMARY KEY,
  owner_key  TEXT NOT NULL,
  org_id     TEXT,
  account_id TEXT NOT NULL DEFAULT 'default',
  token_hash TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',
  device     TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_junshi_wb_pair_token ON junshi_workbench_douyin_pairings(token_hash);

-- 监控台 · 供应商钱包采样（2026-11-04）。只用于画余额趋势，不参与计费。
-- 每 5 分钟一行/供应商；失败也记（ok=0, cny=NULL），趋势里能看出「某家读不到」。
-- ⚠️ 生产是 RDS(MySQL)，建表要手工跑 deploy/production/migrate/53-monitor-wallet-samples-mysql.sql。
CREATE TABLE IF NOT EXISTS monitor_wallet_samples (
  id         TEXT    NOT NULL PRIMARY KEY,
  source_id  TEXT    NOT NULL,
  amount     REAL,
  currency   TEXT,
  cny        REAL,
  ok         INTEGER NOT NULL DEFAULT 0,
  fetched_at TEXT    NOT NULL,
  created_at TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wallet_samples_created ON monitor_wallet_samples(created_at);
CREATE INDEX IF NOT EXISTS idx_wallet_samples_source_created ON monitor_wallet_samples(source_id, created_at);

`;

db.exec(SCHEMA);

// ── 52 · 答题分类（2026-11）──────────────────────────────────────────────────
// 新库在上面 CREATE TABLE 已带 category_id；老库补列，然后从 product_line 回填分类。
try { db.exec('ALTER TABLE quiz_levels ADD COLUMN category_id TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
db.exec('CREATE INDEX IF NOT EXISTS idx_quiz_levels_category ON quiz_levels(category_id)');
db.exec(`INSERT OR IGNORE INTO quiz_categories(id, package_id, name, sort, created_at, updated_at)
  SELECT 'quiz_category_' || lower(hex(randomblob(8))), package_id, product_line, MIN(sort),
         strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')
  FROM quiz_levels
  WHERE category_id IS NULL AND product_line <> ''
  GROUP BY package_id, product_line`);
db.exec(`UPDATE quiz_levels SET category_id=(
    SELECT id FROM quiz_categories c WHERE c.package_id=quiz_levels.package_id AND c.name=quiz_levels.product_line
  ) WHERE category_id IS NULL AND product_line <> ''`);

// ── 十六期补列：聊天消息挂内容方案（对齐原版 plan_ids → 「查看制作方案」）──────────
try { db.exec("ALTER TABLE junshi_workbench_messages ADD COLUMN plan_id TEXT NOT NULL DEFAULT ''"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec("ALTER TABLE junshi_workbench_video_works ADD COLUMN plan_id TEXT NOT NULL DEFAULT ''"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }

// ── 二十期补列（2026-10-26）：视频任务的口播成片简易模式 ───────────────
// production_mode: storyboard=编导稿分镜；talking_head=数字人口播（隐藏分镜）。
// talking_head 存口播配置快照（text/voiceId/imageAssetId/speed/展示名），不是编导稿。
for (const [column, ddl] of [
  ['production_mode', "TEXT NOT NULL DEFAULT 'storyboard'"],
  ['talking_head', "TEXT NOT NULL DEFAULT '{}'"],
  ['avatar_run_id', 'TEXT'],
  // 二十一期：一键托管状态（enabled/autoPackage/stage/confirmedAt/packagedAt）。
  ['auto_host', "TEXT NOT NULL DEFAULT '{}'"],
]) {
  try { db.exec(`ALTER TABLE junshi_workbench_video_works ADD COLUMN ${column} ${ddl}`); }
  catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
}

// ── 十七期补列（2026-10-25）：对话附件 / 任务详情与重试 / 数字人语速与分段 ──────────
try { db.exec("ALTER TABLE junshi_workbench_messages ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
for (const [column, ddl] of [
  ['error', "TEXT NOT NULL DEFAULT ''"],
  ['entity_type', "TEXT NOT NULL DEFAULT ''"],
  ['entity_id', "TEXT NOT NULL DEFAULT ''"],
  ['attempts', 'INTEGER NOT NULL DEFAULT 0'],
  ['payload', "TEXT NOT NULL DEFAULT '{}'"],
  ['retry_of', "TEXT NOT NULL DEFAULT ''"],
]) {
  try { db.exec(`ALTER TABLE junshi_workbench_jobs ADD COLUMN ${column} ${ddl}`); }
  catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
}
for (const [column, ddl] of [
  ['speed', "TEXT NOT NULL DEFAULT 'natural'"],
  ['segments', "TEXT NOT NULL DEFAULT '[]'"],
  ['meta', "TEXT NOT NULL DEFAULT '{}'"],
  ['duration_seconds', 'REAL NOT NULL DEFAULT 0'],
]) {
  try { db.exec(`ALTER TABLE junshi_workbench_avatar_runs ADD COLUMN ${column} ${ddl}`); }
  catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
}

// ── 七期补列：视频渲染行挂到视频工作台任务行（整片/单镜渲染复用同一管道） ──────────
try { db.exec("ALTER TABLE junshi_workbench_video_renders ADD COLUMN work_id TEXT"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('ALTER TABLE junshi_workbench_video_renders ADD COLUMN shot_index INTEGER NOT NULL DEFAULT 0'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec("ALTER TABLE junshi_workbench_video_renders ADD COLUMN kind TEXT NOT NULL DEFAULT 'single'"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }

// ── 十一期补列：同行观察管线（主页 ID / 筛选条件 / 上次同步结果）──────────
for (const [column, ddl] of [
  ['sec_user_id', 'TEXT'],
  ['download_filter', 'TEXT'],
  ['last_sync_at', 'TEXT'],
  ['last_sync_status', 'TEXT'],
  ['last_sync_message', 'TEXT'],
]) {
  try { db.exec(`ALTER TABLE junshi_workbench_refs ADD COLUMN ${column} ${ddl}`); }
  catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
}

// ── 五期补列：文案草稿的发布数据回填（截图 → 多模态识别 → stats JSON） ──────────
try { db.exec("ALTER TABLE junshi_workbench_copy_drafts ADD COLUMN stats TEXT NOT NULL DEFAULT ''"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }

// ── 内容工作台二期补列（2026-10-24）──────────────────────────────────────────
// 文案/视频/素材挂到具体创作账号（默认 'default'，页面显示为「默认账号」），旧数据不动。
// 档案改存 junshi_workbench_account_profiles（旧表主键只有 owner_key，加不了账号维度），
// 旧内容回填到默认账号；INSERT OR IGNORE 每次启动跑都幂等。
try { db.exec("ALTER TABLE junshi_workbench_copy_drafts ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default'"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec("ALTER TABLE junshi_workbench_video_projects ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default'"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec("ALTER TABLE junshi_workbench_assets ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default'"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec("ALTER TABLE junshi_workbench_assets ADD COLUMN folder TEXT NOT NULL DEFAULT ''"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try {
  db.exec(`INSERT OR IGNORE INTO junshi_workbench_account_profiles (owner_key, account_id, org_id, content, created_at, updated_at)
           SELECT owner_key, 'default', org_id, content, created_at, updated_at FROM junshi_workbench_profiles`);
} catch { /* 全新库里旧表为空/不存在时忽略 */ }

// ── 课包/课时的重做字段（2026-09-11，平台侧梳理 P1）────────────────────────────
// 课时可同时支持多种上课类型（画布 + VibeCoding），学生端两个入口并列。
// delivery_mode 保留为「第一种」，兼容既有读取方（学生端门禁、公开接口、老数据）。
try { db.exec('ALTER TABLE course_lessons ADD COLUMN delivery_modes TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 这节课「每个学生」的算力上限（单位：分，50 元 = 5000）。
// 实际拦截在算力网关（令牌额度）；这里的数字用于「课时合计 = 单价 × 参与学生数」与超支告警。
try { db.exec('ALTER TABLE course_lessons ADD COLUMN per_student_budget_fen INTEGER'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 平台课包库存（可授权出去的次数池）；授权给机构时从机构授权单上记账（见 course_assignments.quota_*）。
try { db.exec('ALTER TABLE course_series ADD COLUMN stock_total INTEGER NOT NULL DEFAULT 0'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }

// ── 算力池：一个学生在一个课包上就一个池子，四种模态共用（2026-09-12 用户拍板）────────
// 用户口径：「按学生 × 课包」，并且「视频 / 音乐 / 对话 / 图像 都要算进这个上限里」。
// 因为视频与音乐走不了网关（异步任务要写 new-api 任务插件，见梳理文档 7.2.3），
// **只有应用侧能同时看见四种模态** → 池子的权威账本在应用侧（usage_records.cost_fen），
// 网关的令牌额度退化成宽松兜底。
try {
  db.exec('ALTER TABLE course_series ADD COLUMN per_student_budget_fen INTEGER');
  // 只在「这一次刚加上这一列」时回填一次：把该课包下所有课时的每学生预算**求和**抬到课包上。
  // 求和而不是取其一，是因为原先的填法（每节课 50 元）本意就是「一个课包 5 节课 = 250 元」。
  // ⚠️ 回填故意放在 try 里面：它只在建列那一次跑，之后管理员把课包预算清空不会被它又填回来。
  db.exec(`UPDATE course_series SET per_student_budget_fen = (
    SELECT SUM(lesson.per_student_budget_fen) FROM course_lessons lesson WHERE lesson.series_id = course_series.id
  ) WHERE EXISTS (SELECT 1 FROM course_lessons lesson
                   WHERE lesson.series_id = course_series.id AND lesson.per_student_budget_fen > 0)`);
} catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 账本：每次调用折算出的金额（分）与它属于哪个课包。池子已用 = SUM(cost_fen) WHERE user_id + series_id。
// 失败的调用记 0（不算钱）。cost_fen 是按平台「每次调用预估单价」折算的，不是上游账单 ——
// 精确账单在网关的用量日志里，两者口径差异写在梳理文档 7.4。
try { db.exec('ALTER TABLE usage_records ADD COLUMN cost_fen INTEGER NOT NULL DEFAULT 0'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('ALTER TABLE usage_records ADD COLUMN series_id TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
db.exec('CREATE INDEX IF NOT EXISTS idx_usage_pool ON usage_records(user_id, series_id, created_at DESC)');

// ── 课包版本与发布记录（2026-09-12，平台侧重做梳理 P1 第三刀）──────────────────
// 版本号由人填写（不再「改一次自动 +0.1」）：每次「更新发布」写一条，记录版本号 / 变更说明 / 谁 / 何时。
// 机构端/学生端/官网**读的是快照**（course_series.published_content 与 course_lessons.published_content）：
// 课时的内容、成员与状态都以「最近一次更新发布」那一版为准，没点这一下它们看不到改动。
// ⚠️ 这里的注释原来说"读模型仍是当前内容"，那是旧行为（2026-09-20 修了「没发布的新课时
//    机构端就能选」这个泄漏之后改的），别再照旧话理解。
// 「有没有未发布的改动」用「最近一次版本记录时间 vs 课包与课时的最后修改时间」比较得出，不额外存标记。
db.exec(`CREATE TABLE IF NOT EXISTS course_series_versions (
  id TEXT PRIMARY KEY,
  series_id TEXT NOT NULL,
  version TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'PUBLISHED' CHECK (status IN ('PUBLISHED','ARCHIVED')),
  created_by TEXT,
  created_at TEXT NOT NULL,
  published_at TEXT,
  FOREIGN KEY (series_id) REFERENCES course_series(id) ON DELETE CASCADE
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_course_series_versions ON course_series_versions(series_id, created_at DESC)');

// 已发布内容快照（草稿隔离）：平台端编辑的是实时数据，「更新发布」时把内容定格进这两列；
// 机构端 / 学生端 / 官网读快照 —— 不点「更新发布」它们看不到改动。老数据为空 → 回退实时数据。
try { db.exec('ALTER TABLE course_lessons ADD COLUMN published_content TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('ALTER TABLE course_lessons ADD COLUMN published_title TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('ALTER TABLE course_series ADD COLUMN published_content TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }

// 课包授权给机构的「次数」（板块二）：授权时填 quota_total，机构分给学生时累加 quota_used
try { db.exec('ALTER TABLE course_assignments ADD COLUMN quota_total INTEGER NOT NULL DEFAULT 0'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('ALTER TABLE course_assignments ADD COLUMN quota_used INTEGER NOT NULL DEFAULT 0'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 机构把课包分给学生的许可（唯一约束：同机构同学生同课包只有一条；撤销只清 revoked_at，留痕）
db.exec(`CREATE TABLE IF NOT EXISTS student_course_grants (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  series_id TEXT NOT NULL,
  source_assignment_id TEXT,
  granted_by TEXT,
  granted_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_by TEXT,
  revoke_reason TEXT,
  -- 课包的**次数账**（2026-11-10 起普通课包也按次数）：
  --   · 体验课包（series_type='EXPERIENCE'）：同一个学生可以重复分配、未用的次数预先累积；
  --   · 普通课包（series_type='NORMAL'）：1 次 = 1 个**课时次数**，上 1 节扣 1 次，可重复分配累加。
  -- 两种类型都靠 granted_units / consumed_units 记账；老行默认 1 / 0 语义不变。
  granted_units INTEGER NOT NULL DEFAULT 1,
  consumed_units INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (series_id) REFERENCES course_series(id) ON DELETE CASCADE
)`);
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_student_course_grants_unique ON student_course_grants(org_id, student_id, series_id)');

// 体验次数核销明细：**幂等表** —— 同一场课堂 + 同一个学生只允许扣一次。
// 课堂结束的结算会被重复触发（重复点「结束」、重试、并发），这张表是"只扣一次"的唯一依据；
// 余额与账实一致性也靠它复核（granted_units − consumed_units 应等于未消费次数）。
db.exec(`CREATE TABLE IF NOT EXISTS student_course_grant_consumptions (
  id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  series_id TEXT NOT NULL,
  lesson_id TEXT,
  session_id TEXT NOT NULL,
  units INTEGER NOT NULL DEFAULT 1,
  consumed_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (grant_id) REFERENCES student_course_grants(id) ON DELETE CASCADE
)`);
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_grant_consumptions_unique ON student_course_grant_consumptions(grant_id, session_id, student_id)');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_grant_consumptions_session ON student_course_grant_consumptions(session_id, student_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_grant_consumptions_grant ON student_course_grant_consumptions(grant_id, consumed_at DESC)');

// 授权 / 回收请求的**幂等登记**（2026-11-10 普通课包改成"按课时次数"）。
//
// 为什么需要它：次数改成可累加之后，「同一个请求发两次」= 真扣两次次数。
// 体验课包从 2026-09-24 起就有这个风险，普通课包用量大得多，所以把幂等做成显式契约：
//   机构端每次提交带 `idempotencyKey`（同一机构 + 同一 kind + 同一 key 只处理一次）。
//   第一次：插一行 PENDING → 处理 → 改成 DONE + 存响应体；重复请求直接回放那一份响应。
//   ⚠️ 登记行在**主事务之外**插入：MySQL 下两个并发同 key 请求会在唯一索引上排队，
//      后到的那个读到 DONE 直接回放，不会两边都发次数。
db.exec(`CREATE TABLE IF NOT EXISTS course_grant_requests (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('GRANT','RECLAIM')),
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DONE')),
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`);
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_course_grant_requests_unique ON course_grant_requests(org_id, kind, idempotency_key)');

// 课包许可三账：购买批次、收入事件、收入到购买批次的 FIFO 分摊。
// 财务账只保留业务对象 ID 快照，不做级联外键，避免上游对象删除时抹掉历史。
db.exec(`CREATE TABLE IF NOT EXISTS license_purchase_batches (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  series_id TEXT NOT NULL,
  purchase_type TEXT NOT NULL CHECK (purchase_type IN ('PURCHASE','LEGACY_OPENING_BALANCE')),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  amount_minor INTEGER CHECK (amount_minor IS NULL OR amount_minor >= 0),
  currency TEXT,
  payment_status TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','VOIDED')),
  order_no TEXT,
  contract_no TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  purchased_by TEXT,
  purchased_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK ((purchase_type='LEGACY_OPENING_BALANCE' AND amount_minor IS NULL AND currency IS NULL)
    OR (purchase_type='PURCHASE' AND amount_minor IS NOT NULL AND currency IS NOT NULL))
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_license_purchase_fifo ON license_purchase_batches(assignment_id, status, purchased_at, created_at, id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_license_purchase_org_series ON license_purchase_batches(org_id, series_id, purchased_at DESC)');

db.exec(`CREATE TABLE IF NOT EXISTS license_revenue_events (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  series_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('GRANT','REVERSAL')),
  quantity INTEGER NOT NULL CHECK (quantity IN (-1,1)),
  amount_minor INTEGER,
  currency TEXT,
  reversal_of_event_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  actor_id TEXT,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK ((event_type='GRANT' AND quantity=1 AND reversal_of_event_id IS NULL)
    OR (event_type='REVERSAL' AND quantity=-1 AND reversal_of_event_id IS NOT NULL))
)`);
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_license_revenue_one_reversal ON license_revenue_events(reversal_of_event_id) WHERE reversal_of_event_id IS NOT NULL');
db.exec('CREATE INDEX IF NOT EXISTS idx_license_revenue_grant ON license_revenue_events(grant_id, occurred_at, id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_license_revenue_org_series ON license_revenue_events(org_id, series_id, occurred_at DESC)');

db.exec(`CREATE TABLE IF NOT EXISTS license_revenue_allocations (
  id TEXT PRIMARY KEY,
  revenue_event_id TEXT NOT NULL,
  purchase_batch_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity IN (-1,1)),
  amount_minor INTEGER,
  currency TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (revenue_event_id) REFERENCES license_revenue_events(id) ON DELETE RESTRICT,
  FOREIGN KEY (purchase_batch_id) REFERENCES license_purchase_batches(id) ON DELETE RESTRICT
)`);
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_license_revenue_allocation_event_batch ON license_revenue_allocations(revenue_event_id, purchase_batch_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_license_revenue_allocation_batch ON license_revenue_allocations(purchase_batch_id, created_at, id)');

// 老库只有 course_assignments 次数，没有可信成交金额。opening batch 覆盖完整历史额度，
// 再用历史有效 grant 和 quota_used 缺口重建已用量，保证历史许可可真实 REVERSAL。
db.exec(`INSERT OR IGNORE INTO license_purchase_batches(
    id,assignment_id,org_id,series_id,purchase_type,quantity,amount_minor,currency,payment_status,status,
    order_no,contract_no,idempotency_key,purchased_by,purchased_at,created_at)
  SELECT 'license_purchase_legacy_' || assignment.id, assignment.id, assignment.org_id, assignment.series_id,
    'LEGACY_OPENING_BALANCE', assignment.quota_total, NULL, NULL, 'UNKNOWN',
    CASE WHEN assignment.status='ACTIVE' THEN 'ACTIVE' ELSE 'VOIDED' END,
    NULL, NULL, 'legacy-opening-balance:' || assignment.id, assignment.assigned_by,
    assignment.assigned_at, assignment.assigned_at
  FROM course_assignments assignment
  WHERE assignment.quota_total > 0
    AND NOT EXISTS (SELECT 1 FROM license_purchase_batches existing WHERE existing.assignment_id=assignment.id)`);
// 修正旧版迁移曾按 remaining 建出的批次；一旦已有分摊，数量与状态都不再改写。
db.exec(`UPDATE license_purchase_batches
  SET quantity=(SELECT assignment.quota_total FROM course_assignments assignment WHERE assignment.id=license_purchase_batches.assignment_id),
      status=(SELECT CASE WHEN assignment.status='ACTIVE' THEN 'ACTIVE' ELSE 'VOIDED' END FROM course_assignments assignment WHERE assignment.id=license_purchase_batches.assignment_id)
  WHERE purchase_type='LEGACY_OPENING_BALANCE'
    AND NOT EXISTS (SELECT 1 FROM license_revenue_allocations allocation WHERE allocation.purchase_batch_id=license_purchase_batches.id)
    AND EXISTS (SELECT 1 FROM course_assignments assignment
      WHERE assignment.id=license_purchase_batches.assignment_id AND assignment.quota_total > 0)`);
db.exec(`INSERT OR IGNORE INTO license_revenue_events(
    id,assignment_id,org_id,series_id,grant_id,event_type,quantity,amount_minor,currency,reversal_of_event_id,
    idempotency_key,actor_id,occurred_at,created_at)
  SELECT 'license_revenue_legacy_grant_' || grant.id, grant.source_assignment_id, grant.org_id, grant.series_id,
    grant.id, 'GRANT', 1, NULL, NULL, NULL, 'legacy-grant:' || grant.id, grant.granted_by,
    grant.granted_at, grant.granted_at
  FROM student_course_grants AS \`grant\`
  JOIN license_purchase_batches batch
    ON batch.assignment_id=grant.source_assignment_id AND batch.purchase_type='LEGACY_OPENING_BALANCE'
  WHERE grant.revoked_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM license_revenue_events event WHERE event.grant_id=grant.id)`);
db.exec(`INSERT OR IGNORE INTO license_revenue_allocations(
    id,revenue_event_id,purchase_batch_id,quantity,amount_minor,currency,created_at)
  SELECT 'license_allocation_legacy_grant_' || grant.id, event.id,
    batch.id, 1, NULL, NULL, grant.granted_at
  FROM student_course_grants AS \`grant\`
  JOIN license_purchase_batches batch
    ON batch.assignment_id=grant.source_assignment_id AND batch.purchase_type='LEGACY_OPENING_BALANCE'
  JOIN license_revenue_events event
    ON event.id='license_revenue_legacy_grant_' || grant.id
  WHERE grant.revoked_at IS NULL`);
// quota_used 可能大于仍有效 grant 数；稳定编号的匿名事件补齐缺失历史消耗。
const legacyAssignments = rows(`SELECT assignment.id,assignment.org_id,assignment.series_id,assignment.quota_used,assignment.assigned_at,
    (SELECT COUNT(*) FROM student_course_grants AS \`grant\`
      WHERE grant.source_assignment_id=assignment.id AND grant.revoked_at IS NULL) active_grants
  FROM course_assignments assignment
  JOIN license_purchase_batches batch
    ON batch.assignment_id=assignment.id AND batch.purchase_type='LEGACY_OPENING_BALANCE'
  WHERE assignment.quota_used > 0`);
for (const assignment of legacyAssignments) {
  const missing = Math.max(0, Number(assignment.quota_used) - Number(assignment.active_grants));
  for (let index = 1; index <= missing; index += 1) {
    const suffix = `${assignment.id}_${index}`;
    q(`INSERT OR IGNORE INTO license_revenue_events(
        id,assignment_id,org_id,series_id,grant_id,event_type,quantity,amount_minor,currency,reversal_of_event_id,
        idempotency_key,actor_id,occurred_at,created_at)
      VALUES (?,?,?,?,?,'GRANT',1,NULL,NULL,NULL,?,NULL,?,?)`, [
      `license_revenue_legacy_used_${suffix}`, assignment.id, assignment.org_id, assignment.series_id,
      `legacy-used:${suffix}`, `legacy-used:${suffix}`, assignment.assigned_at, assignment.assigned_at,
    ]);
    q(`INSERT OR IGNORE INTO license_revenue_allocations(
        id,revenue_event_id,purchase_batch_id,quantity,amount_minor,currency,created_at)
      VALUES (?,?,?,1,NULL,NULL,?)`, [
      `license_allocation_legacy_used_${suffix}`, `license_revenue_legacy_used_${suffix}`,
      `license_purchase_legacy_${assignment.id}`, assignment.assigned_at,
    ]);
  }
}
// 排课名单：这一节课谁来上（现状没有这层 —— 学生进班就自动算能上课）
db.exec(`CREATE TABLE IF NOT EXISTS class_lesson_students (
  class_id TEXT NOT NULL,
  lesson_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  added_by TEXT,
  added_at TEXT NOT NULL,
  PRIMARY KEY (class_id, lesson_id, student_id)
)`);


// P6-A01 AI provider policy and org budget migrations; safe for existing databases.
try { db.exec("ALTER TABLE platform_settings ADD COLUMN ai_provider_policy TEXT NOT NULL DEFAULT '{}'"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 作品广场的**分类映射**（2026-09-19）：哪一类作品算「画布作品」、哪一类算「VibeCoding 作品」，
// 由后台配置（用户口径：分类就两个，且要能配置）。JSON：{ "image": "CANVAS", "webpage": "VIBECODING", ... }；
// 没配到的类型走代码里的默认表（见 services/plazaCategories.js）。
try { db.exec("ALTER TABLE platform_settings ADD COLUMN plaza_category_map TEXT NOT NULL DEFAULT '{}'"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 算力网关（new-api）：地址与管理员账号；管理员密码走加密密钥文件（providerSecret.js），不落库。
try { db.exec("ALTER TABLE platform_settings ADD COLUMN compute_gateway TEXT NOT NULL DEFAULT '{}'"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 算力单价（分）：{ perCall: {TEXT,IMAGE,VIDEO,MUSIC}, models: {<模型名>: 分} }。
// 这是「每次调用预估单价」，用于折算池子的消耗（不是上游账单）；模型级优先于模态级。
try { db.exec("ALTER TABLE platform_settings ADD COLUMN compute_pricing TEXT NOT NULL DEFAULT '{}'"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 作品调用模型（2026-11-03）：**独立于 ai_provider_policy** 的一套配置，只给 VibeCoding 作品运行时用。
// 学生作品里 `POST /api/llm` 不带 Key 时走这套（Key 只在服务端）；Agent 的渠道/路由/模型下拉不受影响。
// JSON { enabled, endpoint, model, maxTokens, temperature, timeoutMs, scopes, quotas }；Key 走 providerSecret('works-llm')。
try { db.exec("ALTER TABLE platform_settings ADD COLUMN works_llm TEXT NOT NULL DEFAULT '{}'"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }

// 作品模型日计数：按 (day, scope, subject) 一行。scope = classroom / preview / public；
// subject = 学生 id / 作品 id / IP。只用于配额，不做账单（免费模型也没有金额）。
db.exec(`CREATE TABLE IF NOT EXISTS work_llm_usage (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  scope TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`);
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_work_llm_usage_subject ON work_llm_usage(day, scope, subject_id)');

// Durable upstream attempts are independent of the student charge ledger.
db.exec(`CREATE TABLE IF NOT EXISTS compute_attempts (
  id TEXT PRIMARY KEY, call_id TEXT NOT NULL, attempt INTEGER NOT NULL,
  org_id TEXT, user_id TEXT, project_id TEXT, generation_job_id TEXT,
  modality TEXT NOT NULL, channel_id TEXT, provider TEXT, model TEXT, routed_via TEXT,
  status TEXT NOT NULL, task_id TEXT, output_started INTEGER NOT NULL DEFAULT 0,
  client_request_id TEXT, response_request_id TEXT, response_payload_id TEXT, usage_id TEXT,
  internal_usage_record_id TEXT REFERENCES usage_records(id) ON DELETE SET NULL, gateway_log_id TEXT, actual_channel_id TEXT, provider_account_ref TEXT,
  cost_source TEXT NOT NULL DEFAULT 'UNKNOWN', upstream_cost_fen REAL,
  sale_price_fen REAL,
  cost_rule_snapshot TEXT, sale_snapshot TEXT NOT NULL, error_code TEXT, error_message TEXT,
  created_at TEXT NOT NULL, completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_compute_attempts_call ON compute_attempts(call_id, attempt);
CREATE INDEX IF NOT EXISTS idx_compute_attempts_org ON compute_attempts(org_id, created_at);`);
for (const [table, column, type] of [
  ['generation_jobs', 'compute_snapshot', 'TEXT'], ['usage_records', 'compute_call_id', 'TEXT'],
  // 缓存拆分两列（2026-09-29）：老库靠这里补列；**生产 RDS 侧要手工 ALTER**（固定动作第 4 条）。
  ['usage_records', 'cache_hit_tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['usage_records', 'cache_miss_tokens', 'INTEGER NOT NULL DEFAULT 0'],
]) {
  addColumnIfMissing(table, column, type);
}

// Platform classroom budgets are advisory; never migrate per-student prices into them.
for (const [table, column, type] of [
  ['course_lessons', 'platform_budget_fen', 'INTEGER CHECK (platform_budget_fen IS NULL OR platform_budget_fen >= 0)'],
  ['compute_attempts', 'class_session_id', 'TEXT'],
  ['compute_attempts', 'lesson_id', 'TEXT'],
  ['compute_attempts', 'client_request_id', 'TEXT'],
  ['compute_attempts', 'response_request_id', 'TEXT'],
  ['compute_attempts', 'response_payload_id', 'TEXT'],
  ['compute_attempts', 'usage_id', 'TEXT'],
  ['compute_attempts', 'internal_usage_record_id', 'TEXT REFERENCES usage_records(id) ON DELETE SET NULL'],
  ['compute_attempts', 'gateway_log_id', 'TEXT'],
  ['compute_attempts', 'actual_channel_id', 'TEXT'],
  ['compute_attempts', 'provider_account_ref', 'TEXT'],
  ['compute_attempts', 'cost_rule_snapshot', 'TEXT'],
  // 对外售价观测：只记录「按当时公告价算出的每次调用售价」，不扣学生（usage_records.cost_fen 恒 0）。
  ['compute_attempts', 'sale_price_fen', 'REAL'],
  // 合同单价折算（P90）：这一列只存**上游用量证据**（token / 秒数 / 张数 / 分辨率 / 含音频）。
  // 金额仍然只落在 upstream_cost_fen；缺用量或缺单价时为 NULL（UNKNOWN），绝不按 0 计。
  ['compute_attempts', 'usage_snapshot', 'TEXT'],
]) {
  // 这一段的「判断列不存在」交给 addColumnIfMissing 自己做（这里再判一次就是重复的 TOCTOU）
  addColumnIfMissing(table, column, type);
}
const duplicateComputeAttempt = row('SELECT call_id,attempt,COUNT(*) count FROM compute_attempts GROUP BY call_id,attempt HAVING COUNT(*)>1 LIMIT 1');
if (duplicateComputeAttempt) {
  throw new Error(`compute_attempts contains duplicate (call_id, attempt): ${duplicateComputeAttempt.call_id}/${duplicateComputeAttempt.attempt} (${duplicateComputeAttempt.count})`);
}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_compute_attempts_call_attempt_unique ON compute_attempts(call_id, attempt)');
db.exec('CREATE INDEX IF NOT EXISTS idx_compute_attempts_internal_usage ON compute_attempts(internal_usage_record_id)');
// 已有生产库的该列是在没有外键时 ALTER 出来的，SQLite 不会补回约束；
// 用触发器让老库与新库一样「引用必须存在、删除用量时置空」，且可重复执行。
db.exec(`CREATE TRIGGER IF NOT EXISTS trg_compute_attempts_internal_usage_insert
  BEFORE INSERT ON compute_attempts
  WHEN NEW.internal_usage_record_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usage_records WHERE id=NEW.internal_usage_record_id)
  BEGIN SELECT RAISE(ABORT, 'compute_attempts.internal_usage_record_id must reference usage_records(id)'); END`);
db.exec(`CREATE TRIGGER IF NOT EXISTS trg_compute_attempts_internal_usage_update
  BEFORE UPDATE OF internal_usage_record_id ON compute_attempts
  WHEN NEW.internal_usage_record_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usage_records WHERE id=NEW.internal_usage_record_id)
  BEGIN SELECT RAISE(ABORT, 'compute_attempts.internal_usage_record_id must reference usage_records(id)'); END`);
db.exec(`CREATE TRIGGER IF NOT EXISTS trg_usage_records_clear_attempt_link
  AFTER DELETE ON usage_records
  BEGIN UPDATE compute_attempts SET internal_usage_record_id=NULL WHERE internal_usage_record_id=OLD.id; END`);
// 只有**这一次真的由本进程加上列**时才跑回填：回填是给新列算初值，不能每次启动都重算
// （那会把人工调整过的 student_seats 覆盖回"按课包/学生数推算"的值）。
if (addColumnIfMissing('organizations', 'student_seats', 'INTEGER NOT NULL DEFAULT 0 CHECK (student_seats >= 0)')) {
  db.exec(`UPDATE organizations SET student_seats = MAX(
    COALESCE((SELECT SUM(MAX(0, student_seats)) FROM billing_packages WHERE org_id=organizations.id),0),
    (SELECT COUNT(*) FROM users WHERE org_id=organizations.id AND role='STUDENT' AND deleted_at IS NULL)
  )`);
}
db.exec('CREATE INDEX IF NOT EXISTS idx_compute_attempts_session ON compute_attempts(class_session_id, created_at)');

// AI generation queue hardening fields; safe for existing production databases.
for (const statement of [
  "ALTER TABLE generation_jobs ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE generation_jobs ADD COLUMN max_retries INTEGER NOT NULL DEFAULT 2",
  "ALTER TABLE generation_jobs ADD COLUMN next_attempt_at TEXT",
  "ALTER TABLE generation_jobs ADD COLUMN last_error_at TEXT",
  "ALTER TABLE generation_jobs ADD COLUMN cancelled_at TEXT",
  "ALTER TABLE generation_jobs ADD COLUMN worker_id TEXT",
  // 图生视频的首帧来源（本项目图片素材的 asset_url），重试与异步 worker 复用。
  "ALTER TABLE generation_jobs ADD COLUMN source_asset_url TEXT",
  // 该次生成属于课时里的哪个生成框体（generationBoxes[].id）：每框体只能生成一次，重试沿用。
  "ALTER TABLE generation_jobs ADD COLUMN box_id TEXT",
  // 首尾帧生成时的尾帧来源（本项目图片素材的 asset_url），重试与异步 worker 复用。
  "ALTER TABLE generation_jobs ADD COLUMN last_frame_asset_url TEXT",
  // 全能参考（多素材参考）用到的图片素材地址，JSON 数组，重试与异步 worker 复用。
  "ALTER TABLE generation_jobs ADD COLUMN reference_asset_urls TEXT",
  // 平台没指定、由学生在画布课堂里自选的生成参数（比例/清晰度/时长/含音频），JSON。
  // 异步 worker 会按框体重新解析一次参数，所以必须落库，否则学生的选择会被重算掉。
  "ALTER TABLE generation_jobs ADD COLUMN request_options TEXT",
]) { try { db.exec(statement); } catch (_) {} }
try { db.exec('CREATE INDEX IF NOT EXISTS idx_generation_jobs_queue ON generation_jobs(status, next_attempt_at, created_at)'); } catch (_) {}

// P5-W01 website CMS tables (safe for existing local databases)
try { db.exec(`CREATE TABLE IF NOT EXISTS website_contents (
  content_key TEXT PRIMARY KEY, draft_content TEXT NOT NULL DEFAULT '{}', published_content TEXT,
  draft_version INTEGER NOT NULL DEFAULT 1, published_version INTEGER, updated_by TEXT, published_by TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, published_at TEXT,
  FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL, FOREIGN KEY (published_by) REFERENCES users(id) ON DELETE SET NULL
)`); } catch (_) {}
try { db.exec(`CREATE TABLE IF NOT EXISTS website_content_revisions (
  id TEXT PRIMARY KEY, content_key TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('PUBLISH','ROLLBACK')), changed_by TEXT, reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
  UNIQUE(content_key, version), FOREIGN KEY (content_key) REFERENCES website_contents(content_key) ON DELETE CASCADE, FOREIGN KEY (changed_by) REFERENCES users(id) ON DELETE SET NULL
)`); } catch (_) {}
try { db.exec('CREATE INDEX IF NOT EXISTS idx_website_content_revisions_key_created ON website_content_revisions(content_key, created_at DESC)'); } catch (_) {}

// 播客 / 配音已下线（用户决定不做）：清掉历史开关行，代码里也不再认这两种模态。
try { db.exec("DELETE FROM platform_modality_settings WHERE modality IN ('PODCAST','DUBBING')"); } catch (_) {}

// Seed default platform modality settings if empty
// 2026-09-18：unit_cost 列与 platform_credit_quotas 表已下线（全仓无读取方），种子随之收敛。
{
  const now = new Date().toISOString();
  const exists = row("SELECT COUNT(*) n FROM platform_modality_settings")?.n || 0;
  if (!exists) {
    const defaults = [
      ['pmod_text',    'TEXT',    1, '文本生成', '', 1, now, now],
      ['pmod_image',   'IMAGE',   1, '图像创作', '', 2, now, now],
      ['pmod_music',   'MUSIC',   1, '音乐创作', '', 3, now, now],
      ['pmod_video',   'VIDEO',   1, '视频生成', '', 4, now, now],
      ['pmod_canvas',  'CANVAS',  1, '画布编辑', '', 5, now, now],
    ];
    for (const d of defaults) {
      q(
        'INSERT INTO platform_modality_settings(id,modality,enabled,display_name,description,sort_order,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
        d,
      );
    }
  }
  const aExists = row("SELECT COUNT(*) n FROM platform_alert_thresholds")?.n || 0;
  if (!aExists) {
    const adef = [
      ['palert_balance',     'BALANCE_LOW',       100, 'finance@example.com', 1, '机构余额低于此值触发预警', now, now],
      ['palert_consumption', 'CONSUMPTION_SPIKE', 200, 'ops@example.com',     1, '单日消耗超过此值触发预警', now, now],
      ['palert_quota',       'QUOTA_EXCEEDED',    90,  'ops@example.com',     1, '使用率超过此百分比触发预警', now, now],
    ];
    for (const d of adef) {
      q(
        'INSERT INTO platform_alert_thresholds(id,alert_type,threshold,notify_email,enabled,note,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
        d,
      );
    }
  }
}

// Lightweight forward-compatible migration for classroom AI controls.
try { db.exec("ALTER TABLE class_sessions ADD COLUMN allow_text INTEGER NOT NULL DEFAULT 1"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec("ALTER TABLE usage_records ADD COLUMN generation_job_id TEXT"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec("ALTER TABLE class_sessions ADD COLUMN ai_paused INTEGER NOT NULL DEFAULT 0"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec("ALTER TABLE class_sessions ADD COLUMN student_call_cap INTEGER"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 画布「增量提交」（2026-09-24 用户口径）：提交后画布不锁、出现新产出才能再提交一次。
// 老行留空 = 还没提交过产出，所以第一次提交照样放行（见 apps/server/src/routes/student.js 的 submit）。
try { db.exec("ALTER TABLE student_projects ADD COLUMN last_submitted_output_signature TEXT"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 体验课包（2026-09-24 用户口径）：课包类型独立成一列；许可行加「次数账」两列。
// ⚠️ 老库这两条 ALTER 不能省：只改上面的 CREATE TABLE 的话，**已经在跑的库**永远拿不到这些列。
try { db.exec("ALTER TABLE course_series ADD COLUMN series_type TEXT NOT NULL DEFAULT 'NORMAL'"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 普通课池子开关（2026-11-10 用户口径）：老库补列，默认 1（历史普通课都算进池子）。
try { db.exec('ALTER TABLE course_series ADD COLUMN include_in_normal_pool INTEGER NOT NULL DEFAULT 1'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec("ALTER TABLE student_course_grants ADD COLUMN granted_units INTEGER NOT NULL DEFAULT 1"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec("ALTER TABLE student_course_grants ADD COLUMN consumed_units INTEGER NOT NULL DEFAULT 0"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
for (const statement of [
  "ALTER TABLE works ADD COLUMN copyright_confirmed_at TEXT",
  "ALTER TABLE works ADD COLUMN copyright_confirmed_by TEXT",
  "ALTER TABLE works ADD COLUMN featured_at TEXT",
  "ALTER TABLE works ADD COLUMN featured_by TEXT",
  "ALTER TABLE works ADD COLUMN featured_reason TEXT",
]) {
  try { db.exec(statement); }
  catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
}
db.exec('CREATE INDEX IF NOT EXISTS idx_works_org_featured ON works(org_id, featured_at DESC)');
db.exec('CREATE INDEX IF NOT EXISTS idx_usage_session_user_created ON usage_records(class_session_id, user_id, created_at DESC)');
db.exec('CREATE INDEX IF NOT EXISTS idx_usage_generation_job ON usage_records(generation_job_id)');
// usage_records.work_id 此前从未写入过（works.project_id 唯一，一个项目对应一个作品）。
// 这里一次性回填历史用量，之后由学生提交作品的流程实时维护（见 student.js 的 /projects/:id/submit）。
db.exec(`UPDATE usage_records
         SET work_id=(SELECT works.id FROM works WHERE works.project_id=usage_records.project_id)
         WHERE work_id IS NULL AND project_id IS NOT NULL
           AND EXISTS (SELECT 1 FROM works WHERE works.project_id=usage_records.project_id)`);
// Lightweight forward-compatible migration for AI generation retries.
try { db.exec('ALTER TABLE generation_jobs ADD COLUMN retry_of_job_id TEXT'); }
catch (error) { if (String(error?.message || '').includes('duplicate column name')) { /* column already exists */ } else throw error; }
db.exec('CREATE INDEX IF NOT EXISTS idx_generation_jobs_retry_of ON generation_jobs(retry_of_job_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_generation_jobs_user_created ON generation_jobs(user_id, org_id, created_at DESC)');
// 2026-11-12：生成/算力汇总的冷读索引（与控制面缓存配套）—— 缓存未命中时按 user+org+status 取，
// 不再沿 user_created 索引扫完该用户全部任务再过滤。生产迁移见 deploy/production/migrate/57-*.sql。
db.exec('CREATE INDEX IF NOT EXISTS idx_generation_jobs_user_status ON generation_jobs(user_id, org_id, status)');
db.exec('CREATE INDEX IF NOT EXISTS idx_compute_attempts_user_status ON compute_attempts(user_id, org_id, status, sale_price_fen)');

// Lightweight forward-compatible migration for the class scheduling domain. Existing
// local databases may have been created before makeup sessions were introduced.
try {
  db.exec("ALTER TABLE class_sessions ADD COLUMN session_kind TEXT NOT NULL DEFAULT 'REGULAR'");
} catch (error) {
  if (!String(error?.message || '').includes('duplicate column name')) throw error;
}
try {
  db.exec("ALTER TABLE class_sessions ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'CANVAS'");
} catch (error) {
  if (!String(error?.message || '').includes('duplicate column name')) throw error;
}
try { db.exec('ALTER TABLE billing_packages ADD COLUMN student_seats INTEGER NOT NULL DEFAULT 0'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// Lightweight forward-compatible migration for credit accounting.
try { db.exec('ALTER TABLE org_billing_accounts ADD COLUMN frozen_credits INTEGER NOT NULL DEFAULT 0'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('ALTER TABLE credit_entries ADD COLUMN reversal_of TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_entries_reversal_of ON credit_entries(reversal_of) WHERE reversal_of IS NOT NULL');
// Lightweight forward-compatible migration for student project management.
try { db.exec('ALTER TABLE student_projects ADD COLUMN archived_at TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('ALTER TABLE student_projects ADD COLUMN deleted_at TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
db.exec('CREATE INDEX IF NOT EXISTS idx_projects_student_status_updated ON student_projects(student_id, org_id, status, updated_at DESC)');
db.exec('CREATE INDEX IF NOT EXISTS idx_projects_student_deleted ON student_projects(student_id, deleted_at)');
// Lightweight forward-compatible migration for student account privacy and requests.
// ⚠️ 2026-09-26 全站审计：这一段原来**逐字写了两遍**（第二遍必然全部 duplicate column name 被吞）——
//    纯复制粘贴残留，两段一改一漏就是隐性地基，删掉后一份。
for (const statement of [
  'ALTER TABLE users ADD COLUMN avatar_key TEXT',
  'ALTER TABLE users ADD COLUMN avatar_asset_id TEXT',
  'ALTER TABLE users ADD COLUMN home_token TEXT',
  'ALTER TABLE users ADD COLUMN guardian_name TEXT',
  'ALTER TABLE users ADD COLUMN guardian_phone TEXT',
  'ALTER TABLE users ADD COLUMN guardian_relationship TEXT',
  'ALTER TABLE users ADD COLUMN guardian_consented_at TEXT',
  'ALTER TABLE users ADD COLUMN privacy_showcase_anonymous INTEGER NOT NULL DEFAULT 1',
  'ALTER TABLE users ADD COLUMN privacy_allow_feature INTEGER NOT NULL DEFAULT 1',
]) {
  try { db.exec(statement); }
  catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
}
// ⚠️⭐ 学生个人主页 token 的唯一索引：**故意写成普通 UNIQUE 索引，不写 `WHERE home_token IS NOT NULL`**。
//   ① 两种引擎对 UNIQUE 索引里的 NULL 都视为"互不相同" → 与部分索引完全等价
//      （同 13-partial-indexes-mysql.sql 的 B 组结论：`UNIQUE + 只有 IS NOT NULL` ⇒ 普通 UNIQUE 即可）；
//   ② ⭐ 更要紧：12 号生成器（12-sqlite-to-mysql-ddl.mjs）**会把带 WHERE 的部分索引整个跳过**
//      （`if (/\bWHERE\b/i.test(sql)) { partialIndexes.push(ix); continue; }`），那样它就不知道这列
//      被索引了 → 把这列判成 MEDIUMTEXT → 到 MySQL 上建索引直接失败
//      （`BLOB/TEXT column used in key specification without a key length`，§四十四 挖的就是这个形状）。
//      写成普通索引，生成器才看得见它、把列留成 VARCHAR。
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_home_token ON users(home_token)');
db.exec(`INSERT OR IGNORE INTO platform_settings(id, created_at, updated_at) VALUES (1, '${new Date().toISOString()}', '${new Date().toISOString()}')`);
for (const statement of ['ALTER TABLE course_series ADD COLUMN cu_limit INTEGER', 'ALTER TABLE course_lessons ADD COLUMN cu_limit INTEGER', 'ALTER TABLE generation_jobs ADD COLUMN cu_reservation_id TEXT']) {
  try { db.exec(statement); } catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
}
// 2026-09-18（用户口径：学生算力上限 6 套收敛成 1 套按钱的）：**课包 CU 额度**那套整体退役 ——
// `student_course_cu_quotas` / `student_course_cu_ledger` 两张表的 CREATE 已从这里删除，
// 配套索引一并删掉（services/courseCuLedger.js 也已删除）。
// ⚠️ **不写 DROP**：老库里的这两张表与数据原样保留（表还在、没人再读写），只是新库不再建。
// 退役原因：写入方 `cu_limit` 全仓无人写 → 额度恒 UNLIMITED、两张表永远是空的（看着配了其实不生效）。
// 上面那三列（course_series/course_lessons.cu_limit、generation_jobs.cu_reservation_id）同样属于这套，
// 也保留列不删（老库有数据），但已无读取方。

// Lightweight forward-compatible migration for user credit adjustment tracking.
db.exec(`CREATE TABLE IF NOT EXISTS user_credit_adjustments (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  credits_before INTEGER NOT NULL,
  credits_after INTEGER NOT NULL,
  credits_change INTEGER NOT NULL,
  reason TEXT,
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('ALLOCATION','ADJUSTMENT','RECLAIM')),
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (actor_id) REFERENCES users(id)
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_user_credit_adjustments_user ON user_credit_adjustments(user_id, created_at DESC)');
db.exec('CREATE INDEX IF NOT EXISTS idx_user_credit_adjustments_org ON user_credit_adjustments(org_id, created_at DESC)');

export function q(sql, params = []) { return db.prepare(sql).run(...params); }
export function rows(sql, params = []) { return db.prepare(sql).all(...params); }
export function row(sql, params = []) { return db.prepare(sql).get(...params); }
export function count(sql, params = []) { return Number(row(sql, params).n || 0); }
export function one(sql, params = []) { return db.prepare(sql).get(...params); }
export { json, parseJson, hashPassword, id, nowIso, formatOrgCode };

/**
 * 加列（幂等），并且**容忍并发启动**。
 *
 * 为什么不能只写 `if (不存在) ALTER`：多进程同时 import 本文件（它 import 时就跑一遍迁移）时，
 * 「判断不存在」与「ALTER」之间会被另一个进程插进来（TOCTOU），后到的那次拿到
 * `duplicate column name` 并**崩在启动路径上**。
 * 2026-09-18 晚复现：同一条库路径起 4 个进程、跑 32 次，出现过 1 次 duplicate column name
 * （`.tmp/verify-startup-race.mjs`）。
 * ⚠️ **只有 `duplicate column name` 可以吞**（列已经在了正是我们要的结果）；别写成 `catch {}` ——
 * 那会把真正的迁移失败一起吞掉，问题会变成"上线之后才发现少了一列/列不对"。
 * 注意这不是"根治"：根本问题是**多个进程各自跑全量迁移**，真要根治得让启动迁移在跨进程上加一把锁、
 * 只让一个进程迁移（见交接文档 §十.G）。这一步只是把其中一类崩法消掉。
 */
export function addColumnIfMissing(table, column, type) {
  if (rows(`PRAGMA table_info(${table})`).some((item) => item.name === column)) return false;
  try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`); return true; }
  catch (error) {
    if (!/duplicate column name/i.test(String(error?.message || ''))) throw error;
    // 另一个进程刚把它加上了：那就**不是"我加的"**，调用方那段一次性回填交给它跑。
    return false;
  }
}

export function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = fn(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

// ─────────────────── 异步数据访问 API（RDS 改造用，2026-09-23 加）───────────────────
//
// 这套是给**阶段 1**（把数据访问从同步改成异步、真正接上 RDS）准备的。加它的这一刻
// **不影响任何现有行为**：应用现在用的还是上面那套同步 API，这里只是先把门开出来。
// 改造完成后这几个函数的**实现**换成 mysql2（真异步），而**调用点一行都不用再改**。
//
// ✅ **可以增量改造**（这一点我最初判断错了，实测后更正）：转换期这一层是"同步实现的异步外壳"
//    （底下就是同步的 row/rows/q，没有任何真实 I/O），而 `await` 一个**已 resolve** 的 Promise
//    只会进微任务队列 —— Node 会在处理下一个宏任务（别的请求）之前把微任务排空，
//    **所以不会发生"别的请求挤进同一个事务"**。于是可以一个文件一个文件地改、应用全程可用。
//
// ⚠️ 真正的交界在**切换那一刻**：换成 mysql2 之后 `await` 是一次真实网络往返，**会**让出事件循环，
//    那时事务必须用专用连接 —— 用 AsyncLocalStorage 记录"当前事务的连接"、
//    让模块级的 aq/arow/... 自动路由过去，**这样那 70 处事务调用点一行都不用改**。
//
// 漏 `await` 是这个改造里最危险的错：`node --check` 抓不到、运行时不报错，
// 表现为"拿 Promise 当数据用"（`if (user)` 恒真、`user.id` 是 undefined、`[...rows]` 空数组）。
// 下面的 pendingResult() 就是让它**当场炸**的机制 —— 没有它，1203 处里漏掉的那些
// 只能靠通读代码发现。
function pendingResult(value, sql) {
  const promise = Promise.resolve(value);
  return new Proxy(promise, {
    get(target, prop, receiver) {
      // Promise 自身的协议 / 调试用的符号放行。
      // ⚠️ 必须返回**绑定到 target 的函数**：`await proxy` 是"在 proxy 上调用 then"，
      //    所以调用时的 this 会是 Proxy —— 直接返回 target 上的方法不够，会报
      //    "Method Promise.prototype.then called on incompatible receiver"（踩了两次）。
      if (prop === 'then' || prop === 'catch' || prop === 'finally'
        || prop === Symbol.toStringTag
        || (typeof prop === 'symbol' && String(prop).includes('inspect'))) {
        const fn = Reflect.get(target, prop, target);
        return typeof fn === 'function' ? fn.bind(target) : fn;
      }
      throw new Error(
        `[数据访问] 这里漏了 await —— 拿到的是 Promise，不是数据。SQL: ${String(sql).slice(0, 100)}`,
      );
    },
  });
}

// ⚠️ 这几个**不能写成 `async function`**：`async` 函数返回的是**原生 Promise**，
//    它会把上面的 Proxy"吞掉"，于是漏 await 时又变成静默的了（我第一版就是这么写的，
//    测的时候才发现检测器根本不触发）。直接 return Proxy：`await` 走 then、属性访问就炸。
//
// ─────────── 全局执行队列：让"两个异步任务的 SQL 不会互相插进对方的事务里" ───────────
//
// 为什么需要它（2026-09-23 实测踩到，而且**推翻了方案文档里"转换期不会交错"那句**）：
//   方案里那次实测测的是**宏任务**（`setImmediate` 的回调会不会插进来）—— 结论对，但不充分。
//   `await` 会让出的是**微任务队列**：进程里另一个异步任务（后台 worker、定时器）如果此刻正好
//   有排队的续体，它就会在"BEGIN 与 COMMIT 之间"跑 SQL。实测症状：
//   `Error: cannot start a transaction within a transaction`（aiGeneration 的 worker 与请求路径撞上），
//   更安静的变体是"别人的 INSERT 混进我的事务里、跟着我一起回滚"。
//   同步时代不会发生这件事：同步代码一口气跑完，中间没有让出点。
//
// 做法：所有数据访问都排到 `dbLock` 这一条链上；**事务**持有它直到 fn 跑完，
//   事务内部（同一个异步上下文，用 AsyncLocalStorage 认领）保持**同步执行**，不重复排队（否则自锁）。
//   代价：语句的实际执行从"调用那一刻"变成"拿到锁那一刻"。所有调用点都 await 过（p137 门禁 = 0），
//   所以顺序语义不变。
//
// ⚠️ 这是**转换期**（底下还是同步 SQLite 单连接）的正确性机制。切到 mysql2 之后，
//   每条语句各自取连接，"混进别人的事务"这件事天然不存在，届时这把锁可以退化成
//   "只保护事务连接分配"（见阶段 1 方案"切换那一刻"）。
const txContext = new AsyncLocalStorage();
let dbLock = Promise.resolve();
const inTransaction = () => Boolean(txContext.getStore()?.ownsLock);

/** 事务外：排到全局队列上执行（拿到锁才真正跑 SQL） */
function queuedResult(exec, sql) {
  const promise = dbLock.then(exec);
  return pendingResult(promise, sql);
}

// 查询条数统计（2026-11-12）：默认关闭，只在 PLATFORM_DB_COUNT_QUERIES=1 时累加 —— 给 N+1 守卫用。
export const dbQueryStats = { count: 0 };
const countDbQueries = process.env.PLATFORM_DB_COUNT_QUERIES === '1';
function noteDbQuery() { if (countDbQueries) dbQueryStats.count += 1; }

export function aq(sql, params = []) {
  noteDbQuery();
  return inTransaction() ? pendingResult(q(sql, params), sql) : queuedResult(() => q(sql, params), sql);
}
export function arows(sql, params = []) {
  noteDbQuery();
  return inTransaction() ? pendingResult(rows(sql, params), sql) : queuedResult(() => rows(sql, params), sql);
}
export function arow(sql, params = []) {
  noteDbQuery();
  return inTransaction() ? pendingResult(row(sql, params), sql) : queuedResult(() => row(sql, params), sql);
}
export function aone(sql, params = []) {
  noteDbQuery();
  return inTransaction() ? pendingResult(one(sql, params), sql) : queuedResult(() => one(sql, params), sql);
}
export function acount(sql, params = []) {
  noteDbQuery();
  return inTransaction() ? pendingResult(count(sql, params), sql) : queuedResult(() => count(sql, params), sql);
}

/**
 * 异步事务：与同步版 BEGIN IMMEDIATE / COMMIT / ROLLBACK 语义一致，但支持 await 的 fn。
 * 全程持有全局锁 —— 这是"不让别的异步任务把 SQL 插进本事务"的唯一手段（转换期）。
 */
export async function atransaction(fn) {
  if (inTransaction()) throw new Error('[事务] 不支持嵌套事务（与 SQLite "cannot start a transaction within a transaction" 同一约束）');
  const run = dbLock.then(async () => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = await txContext.run({ ownsLock: true }, fn); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  });
  // 锁本身不能被拒绝污染：否则后面所有操作都会跟着炸（失败要让**调用方**看到，不是让队列看到）
  dbLock = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * 顺序版 map：`await amap(list, async (x, i) => …)`。
 *
 * 为什么不能直接用 `Promise.all(list.map(async …))`（2026-09-23 实测踩到）：
 * 同步代码里 `list.map(fn)` 是**一个接一个**跑的，所以 fn 对外层状态的写入是**有序**的。
 * 换成 `Promise.all` 之后所有回调同时起跑 → 依赖顺序的逻辑静默出错。
 * 实例：`admin/helpers.js` 的 `previewImport` 用 `seenLogins` 这个 Set 累积判「本批次登录名重复」，
 * 包上 Promise.all 后每一项都在别人写入之前就查完了集合 → 批次内重复一条都查不出来（p101 挂在两项）。
 *
 * ⚠️ 更远的理由：等实现换成 mysql2（真 I/O）之后，`Promise.all` 就是**真并发** ——
 * 一个请求内的多条 SQL 会交错执行、顺序不再确定。顺序版把这层风险整类消掉；
 * 真要并发的场合应当**显式**写 `Promise.all`，而不是让这次改造顺手改掉语义。
 */
export async function amap(list, fn) {
  const out = [];
  for (let i = 0; i < list.length; i += 1) out.push(await fn(list[i], i, list));
  return out;
}

// P4-C03 migration: notification event deduplication, failure retry, ignore/archive
try { db.exec("ALTER TABLE notification_recipients ADD COLUMN event_key TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE notification_recipients ADD COLUMN failure_reason TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE notification_recipients ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0"); } catch (_) {}
try { db.exec("ALTER TABLE notification_recipients ADD COLUMN max_retries INTEGER NOT NULL DEFAULT 3"); } catch (_) {}
try { db.exec("ALTER TABLE notification_recipients ADD COLUMN ignored INTEGER NOT NULL DEFAULT 0"); } catch (_) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_notification_recipient_event_key ON notification_recipients(event_key, user_id)"); } catch (_) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_notification_recipient_failed ON notification_recipients(user_id, delivery_status, ignored) WHERE delivery_status='FAILED'"); } catch (_) {}

const _eventsTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='notification_events'").get();
if (!_eventsTable) {
  db.exec(`CREATE TABLE IF NOT EXISTS notification_events (
    id TEXT PRIMARY KEY,
    event_key TEXT NOT NULL,
    event_type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    org_id TEXT,
    audience TEXT NOT NULL DEFAULT '{}',
    target_url TEXT,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DELIVERED','SUPPRESSED','FAILED')),
    suppressed_at TEXT,
    suppress_reason TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE SET NULL,
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
  )`);
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_events_key ON notification_events(event_key)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_notification_events_status ON notification_events(status, created_at DESC)");
}

export function initDatabase() { return db; }







// P5-W02 leads 表（演示预约）
db.exec(`CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  org_name TEXT NOT NULL,
  contact_name TEXT NOT NULL,
  contact_phone TEXT NOT NULL,
  intent TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'NEW'
    CHECK (status IN ('NEW','CONTACTED','DEMO_SCHEDULED','CONVERTED','CLOSED')),
  admin_notes TEXT NOT NULL DEFAULT '',
  assigned_to TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  legal_consent_version TEXT,
  legal_consented_at TEXT
)`);
try { db.exec('ALTER TABLE leads ADD COLUMN legal_consent_version TEXT'); } catch (_) {}
try { db.exec('ALTER TABLE leads ADD COLUMN legal_consented_at TEXT'); } catch (_) {}
try { db.exec('CREATE INDEX IF NOT EXISTS idx_leads_status_created ON leads(status, created_at DESC)'); } catch (_) {}
try { db.exec('CREATE INDEX IF NOT EXISTS idx_leads_phone ON leads(contact_phone)'); } catch (_) {}

// P5-W04 works 公开分享字段
try { db.exec('ALTER TABLE works ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
try { db.exec('ALTER TABLE works ADD COLUMN share_token TEXT'); } catch (_) {}
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_works_share_token ON works(share_token) WHERE share_token IS NOT NULL'); } catch (_) {}

// ── 作品「存储层」状态机统一（C2，2026-09-13）─────────────────────────────────
// 之前画布作品的「下架」**复用了 REJECTED**（和「审核不通过」同一个值），下架原因也只能塞进
// teacher_comment（那是审核意见的列）→ 库里分不清「被驳回」与「被下架」，账面上也就分不出来。
// 现在给下架单独的列 + 单独的 status（UNPUBLISHED，见 services/domainState.js）：
//   teacher_comment  只放「审核意见」（驳回时）
//   unpublish_reason 只放「下架原因」（学生能看到的那句）
// ⚠️ 历史行不做「猜着迁移」：老数据里 REJECTED + teacher_comment 无法可靠区分是驳回还是下架
//    （没有 published_at 这类痕迹可比对），所以保持原样；normalizeWork 读取时用 teacher_comment 兜底，
//    这些行的界面话术仍然正确。生产库当前 works 为 0 行，等于没有历史包袱。
try { db.exec('ALTER TABLE works ADD COLUMN unpublish_reason TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('ALTER TABLE works ADD COLUMN unpublished_at TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 2026-11-03：课堂结束时系统自动提交的画布作品（学生没点提交）。见 sessionAutoSubmit.js。
try { db.exec('ALTER TABLE works ADD COLUMN auto_submitted INTEGER NOT NULL DEFAULT 0'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }

// works.status 的 CHECK 里要能容纳 UNPUBLISHED（C2）。SQLite 不能直接改 CHECK，
// 按官方推荐重建一次表（与上面 file_assets 那次同一套做法）。
// 幂等：只在旧约束里没有 UNPUBLISHED 时执行；PRAGMA foreign_keys 必须在事务外切换，
// 否则 DROP TABLE 会按外键 ON DELETE CASCADE 连带清空 work_reports / work_submissions / 批注等子表。
// ⚠️ 新表的列必须**把 ALTER 加过的列都写全**（is_public / share_token / unpublish_reason / unpublished_at），
//    索引也要重建 —— 漏一个就是静默丢数据/丢约束。
const worksDdl = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='works'").get()?.sql || '');
if (worksDdl && !worksDdl.includes("'UNPUBLISHED'")) {
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE works_migrated (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      org_id TEXT,
      class_id TEXT,
      course_lesson_id TEXT,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      canvas_snapshot TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','PUBLISHED','UNPUBLISHED')),
      teacher_comment TEXT,
      reviewed_by TEXT,
      reviewed_at TEXT,
      copyright_confirmed_at TEXT,
      copyright_confirmed_by TEXT,
      featured_at TEXT,
      featured_by TEXT,
      featured_reason TEXT,
      submitted_at TEXT NOT NULL,
      is_public INTEGER NOT NULL DEFAULT 0,
      share_token TEXT,
      unpublish_reason TEXT,
      unpublished_at TEXT,
      auto_submitted INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (project_id) REFERENCES student_projects(id) ON DELETE CASCADE
    )`);
    db.exec(`INSERT INTO works_migrated (
      id, project_id, student_id, org_id, class_id, course_lesson_id, title, description, canvas_snapshot,
      status, teacher_comment, reviewed_by, reviewed_at, copyright_confirmed_at, copyright_confirmed_by,
      featured_at, featured_by, featured_reason, submitted_at, is_public, share_token, unpublish_reason, unpublished_at, auto_submitted
    ) SELECT
      id, project_id, student_id, org_id, class_id, course_lesson_id, title, description, canvas_snapshot,
      status, teacher_comment, reviewed_by, reviewed_at, copyright_confirmed_at, copyright_confirmed_by,
      featured_at, featured_by, featured_reason, submitted_at,
      COALESCE(is_public, 0), share_token, unpublish_reason, unpublished_at, COALESCE(auto_submitted, 0)
    FROM works`);
    db.exec('DROP TABLE works');
    db.exec('ALTER TABLE works_migrated RENAME TO works');
    db.exec('CREATE INDEX IF NOT EXISTS idx_works_org_submitted ON works(org_id, submitted_at DESC)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_works_work_data_scope ON works(org_id, class_id, course_lesson_id, submitted_at DESC)');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_works_project_unique ON works(project_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_works_org_featured ON works(org_id, featured_at DESC)');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_works_share_token ON works(share_token) WHERE share_token IS NOT NULL');
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

// ── 课堂成为主对象（2026-09-13 用户拍板：班级彻底退场，只剩课堂）──────────────────────────
// class_sessions 的 CHECK 要容纳 PENDING / DISSOLVED，class_id 要可空、started_* 要可空
// （待上课时还没开始）、并新增 title / series_id / teacher_id / created_at。
// SQLite 改不了 CHECK 与 NOT NULL，按官方推荐重建表（与 file_assets / works 同一套做法）。
// 幂等：只在旧约束（没有 PENDING）时执行；PRAGMA foreign_keys 必须在事务外切换。
// ⚠️ 老行没有 title/series_id/teacher_id：从课时推课包、从 started_by 或班级的负责老师推 teacher_id，
//    并把 created_at 回填成 started_at（老课堂本来就是"创建即开始"）。
const sessionDdl = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='class_sessions'").get()?.sql || '');
if (sessionDdl && !sessionDdl.includes("'PENDING'")) {
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE class_sessions_migrated (
      id TEXT PRIMARY KEY,
      title TEXT,
      org_id TEXT,
      class_id TEXT,
      series_id TEXT,
      lesson_id TEXT,
      teacher_id TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACTIVE','ENDED','DISSOLVED')),
      delivery_mode TEXT NOT NULL DEFAULT 'CANVAS',
      session_credit_cap INTEGER,
      platform_budget_fen INTEGER,
      session_kind TEXT NOT NULL DEFAULT 'REGULAR',
      consumed_credits_total INTEGER NOT NULL DEFAULT 0,
      ai_paused INTEGER NOT NULL DEFAULT 0,
      student_call_cap INTEGER,
      allow_text INTEGER NOT NULL DEFAULT 1,
      allow_image INTEGER NOT NULL DEFAULT 1,
      allow_music INTEGER NOT NULL DEFAULT 1,
      allow_video INTEGER NOT NULL DEFAULT 0,
      allow_podcast INTEGER NOT NULL DEFAULT 0,
      allow_dubbing INTEGER NOT NULL DEFAULT 0,
      started_by TEXT,
      started_at TEXT,
      ended_by TEXT,
      ended_at TEXT,
      ended_reason TEXT,
      created_at TEXT,
      updated_at TEXT,
      FOREIGN KEY (lesson_id) REFERENCES course_lessons(id) ON DELETE SET NULL,
      FOREIGN KEY (teacher_id) REFERENCES users(id) ON DELETE SET NULL
    )`);
    db.exec(`INSERT INTO class_sessions_migrated (
      id, title, org_id, class_id, series_id, lesson_id, teacher_id, status, delivery_mode,
      session_credit_cap, session_kind, consumed_credits_total, ai_paused, student_call_cap,
      allow_text, allow_image, allow_music, allow_video, allow_podcast, allow_dubbing,
      started_by, started_at, ended_by, ended_at, ended_reason, created_at, updated_at
    ) SELECT
      session.id,
      COALESCE((SELECT lesson.title FROM course_lessons lesson WHERE lesson.id = session.lesson_id), '课堂'),
      (SELECT owner.org_id FROM users owner WHERE owner.id = COALESCE(session.started_by, (SELECT klass.teacher_id FROM classes klass WHERE klass.id = session.class_id))),
      session.class_id,
      (SELECT lesson.series_id FROM course_lessons lesson WHERE lesson.id = session.lesson_id),
      session.lesson_id,
      COALESCE(session.started_by, (SELECT klass.teacher_id FROM classes klass WHERE klass.id = session.class_id)),
      session.status, session.delivery_mode,
      session.session_credit_cap, session.session_kind, session.consumed_credits_total, session.ai_paused, session.student_call_cap,
      session.allow_text, session.allow_image, session.allow_music, session.allow_video, session.allow_podcast, session.allow_dubbing,
      session.started_by, session.started_at, session.ended_by, session.ended_at, session.ended_reason,
      session.started_at, COALESCE(session.ended_at, session.started_at)
    FROM class_sessions session`);
    db.exec('DROP TABLE class_sessions');
    db.exec('ALTER TABLE class_sessions_migrated RENAME TO class_sessions');
    db.exec('CREATE INDEX IF NOT EXISTS idx_class_sessions_status ON class_sessions(status, created_at DESC)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_class_sessions_teacher ON class_sessions(teacher_id, status)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_class_sessions_lesson ON class_sessions(lesson_id, status)');
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}
// org_id：课堂属于机构（列表与权限过滤都用它）。老库（先前重建过、还没有这列）在这里补上并回填。
try { db.exec('ALTER TABLE class_sessions ADD COLUMN org_id TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('UPDATE class_sessions SET org_id=(SELECT owner.org_id FROM users owner WHERE owner.id = class_sessions.teacher_id) WHERE org_id IS NULL'); } catch (_) {}

try { db.exec('ALTER TABLE class_sessions ADD COLUMN platform_budget_fen INTEGER CHECK (platform_budget_fen IS NULL OR platform_budget_fen >= 0)'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 算力**观测**上限（2026-09-18 唯一保留的那套，按**上游成本**，分；NULL = 不设观测上限；
// 只观测、不拦人）。老库补列时**一律 NULL**（不填就不设）—— 绝不从 platform_budget_fen（整场基准）
// 或已退役的 student_call_cap（次数）回填：回填等于凭空给老课堂造出一个"看起来超了"的假分母。
try { db.exec('ALTER TABLE class_sessions ADD COLUMN student_cost_cap_fen INTEGER CHECK (student_cost_cap_fen IS NULL OR student_cost_cap_fen >= 0)'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 课堂表的索引统一在这里建：旧库要先重建出 created_at/teacher_id 才能建（写在基础 DDL 里会让老库初始化当场报错）
db.exec('CREATE INDEX IF NOT EXISTS idx_class_sessions_status ON class_sessions(status, created_at DESC)');
db.exec('CREATE INDEX IF NOT EXISTS idx_class_sessions_teacher ON class_sessions(teacher_id, status)');
db.exec('CREATE INDEX IF NOT EXISTS idx_class_sessions_lesson ON class_sessions(lesson_id, status)');

// 旧的部分唯一索引（一班一活跃课堂）在新模型里没有意义：同一节课允许多位老师各开一个课堂，
// 「同一个学生在同一节课不能同时在两个课堂」由 session_students 与服务端事务保证。
try { db.exec('DROP INDEX IF EXISTS idx_class_sessions_active'); } catch (_) {}

db.exec(`CREATE TABLE IF NOT EXISTS session_students (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  lesson_id TEXT,
  series_id TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACTIVE','COMPLETED','INCOMPLETE','REMOVED')),
  added_by TEXT,
  added_at TEXT NOT NULL,
  removed_by TEXT,
  removed_at TEXT,
  removed_reason TEXT,
  completed_at TEXT,
  completed_cost_fen INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  FOREIGN KEY (session_id) REFERENCES class_sessions(id) ON DELETE CASCADE,
  FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_session_students_unique ON session_students(session_id, student_id) WHERE status <> 'REMOVED';
CREATE INDEX IF NOT EXISTS idx_session_students_student ON session_students(student_id, lesson_id, status);
CREATE INDEX IF NOT EXISTS idx_session_students_session ON session_students(session_id, status);`);

// VibeCoding「发送次数」（2026-09-19 用户口径）：建课时选 VibeCoding 就可以设「发送按钮能按几次」。
// ⚠️ 数的是**学生按了几次发送**，不是网关被调了几次 —— dsh 自己也会发模型请求（压缩历史、起标题、
//    多轮工具调用），按调用次数算会让「按 1 次发送」吃掉好几次额度。
//    判据：网关每次都收到**完整对话历史**，所以「对话里 user 消息条数的单调最大值」就是发送次数 ——
//    学生按一次发送只会让历史多一条 user 消息，内部请求不改变它；历史被压缩会变短，所以取最大值
//    （只增不减）；编辑/重发导致条数不增时不追加（对学生有利的方向）。
//    存在 session_students 上：它本来就是「每学生每场课堂」的状态表（completed_cost_fen 同一层）。
//    老库补列默认 0 = 还没数到任何发送（**不是**"已用满"，别反过来回填）。
//    ⚠️ 必须放在 CREATE TABLE session_students **之后**（放前面会在新库上 no such table）。
try { db.exec('ALTER TABLE session_students ADD COLUMN vibecoding_sends INTEGER NOT NULL DEFAULT 0'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }

// ── 发送次数幂等台账（2026-11-01）──────────────────────────────────────────────
// 客户端从 0.1.8 起给每次真实发送派生出的**所有**模型请求带 `x-zcode-send-id`（同一个用户发送
// 产生的工具轮、压缩、起标题、子代理、SSE 重试都复用同一个值）。于是平台不必再从对话历史里
// 猜"这是不是学生按的" —— 直接按 send_id 去重就是准确值。
//
// 判据换成行数：**这张表里 (session, student) 的行数 = 真实发送次数**。
// `session_students.vibecoding_sends` 退化成缓存/兼容字段（旧的启发式路径还在用它）。
//
// ⚠️ 主键就是幂等键：同一条请求重试 100 次、并发 8 路，INSERT 只成功一次 ——
//    **不要**写成"先 SELECT 再 INSERT"，那是 check-then-act，并发下必然多记。
// ⚠️ 老客户端不带这个头：走原来的启发式路径（见 vibecodingLessonSettings.js），
//    两套**按"这个学生这场课堂有没有台账行"隔离**，不会混写。
db.exec(`CREATE TABLE IF NOT EXISTS session_vibecoding_sends (
  session_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  send_id TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  PRIMARY KEY (session_id, student_id, send_id)
);`);

// 平台级 VibeCoding 全局提示词（2026-11-01，客户端契约见《给平台-课堂发送计数与全局提示词》）。
// 正文走 client-context.globalSystemPrompt 下发；revision 只进诊断日志、绝不进模型上下文。
// 32 KiB 的上限在接口层校验（这里不做 CHECK —— 存量/SQLite 的 TEXT 没有长度概念）。
try { db.exec('ALTER TABLE platform_settings ADD COLUMN vibecoding_global_prompt TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('ALTER TABLE platform_settings ADD COLUMN vibecoding_global_prompt_revision TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }

// 历史课堂的学生回填 —— 只认**证据**：确实在这节课消耗过算力的人判为「已完课」。
// 不按「今天的班级名单」回填：班级成员是可变的，用今天的名单去还原当时谁在这节课上，等于编数据。
// 幂等：`NOT EXISTS (同课堂已有学生行)` 保证只回填「新模型之前的老课堂」，跑第二遍什么都不做。
db.exec(`INSERT OR IGNORE INTO session_students(
    id, session_id, student_id, org_id, lesson_id, series_id, status, added_at, completed_at, completed_cost_fen, updated_at
  )
  SELECT 'ssmig_' || record.class_session_id || '_' || record.user_id,
         record.class_session_id, record.user_id, record.org_id,
         session.lesson_id, session.series_id, 'COMPLETED',
         COALESCE(session.ended_at, session.started_at, record.created_at),
         session.ended_at, SUM(record.cost_fen), COALESCE(session.ended_at, record.created_at)
  FROM usage_records record
  JOIN class_sessions session ON session.id = record.class_session_id
  WHERE record.status='SUCCESS'
    AND session.status IN ('ENDED','DISSOLVED')
    AND NOT EXISTS (SELECT 1 FROM session_students existing WHERE existing.session_id = record.class_session_id)
  GROUP BY record.class_session_id, record.user_id`);

// 作品/项目归属到课堂（教师数据范围的新落点：教师只看得到自己课堂里的作品）
try { db.exec('ALTER TABLE works ADD COLUMN class_session_id TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('ALTER TABLE student_projects ADD COLUMN class_session_id TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }

// 批次 D 回填（幂等）：老作品的 class_session_id 是空的 —— 提交时曾经只抄了 class_id（班级口径），
// 而教师的数据范围现在按课堂圈定，不回填的话**教师会静默看不到这些作品**。
// 两级、都只按**证据**回填，不硬猜：
//   ① 项目上记着的课堂（批次 C 之后建的项目都有）；
//   ② 退一步：这个学生在这节课上的课堂名单记录（session_students）—— 迁移时按「消耗过算力」
//      回填出来的那些，就是「他当时确实在这节课的某个课堂上」的直接证据。
// 两级都没有（比如从没进过任何课堂）就留空：那种作品只有机构管理员看得到，不给教师瞎认领。
try {
  db.exec(`UPDATE works SET class_session_id = (
      SELECT project.class_session_id FROM student_projects project
       WHERE project.id = works.project_id AND project.class_session_id IS NOT NULL
    )
    WHERE works.class_session_id IS NULL
      AND EXISTS (SELECT 1 FROM student_projects project
                   WHERE project.id = works.project_id AND project.class_session_id IS NOT NULL)`);
  db.exec(`UPDATE works SET class_session_id = (
      SELECT part.session_id FROM session_students part
       WHERE part.student_id = works.student_id AND part.lesson_id = works.course_lesson_id
       ORDER BY COALESCE(part.completed_at, part.added_at) DESC LIMIT 1
    )
    WHERE works.class_session_id IS NULL
      AND works.course_lesson_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM session_students part
                   WHERE part.student_id = works.student_id AND part.lesson_id = works.course_lesson_id)`);
  // 项目同理：老项目没记课堂时，用他在那节课上的名单记录补上（同样只按证据）
  db.exec(`UPDATE student_projects SET class_session_id = (
      SELECT part.session_id FROM session_students part
       WHERE part.student_id = student_projects.student_id AND part.lesson_id = student_projects.course_lesson_id
       ORDER BY COALESCE(part.completed_at, part.added_at) DESC LIMIT 1
    )
    WHERE student_projects.class_session_id IS NULL
      AND student_projects.course_lesson_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM session_students part
                   WHERE part.student_id = student_projects.student_id AND part.lesson_id = student_projects.course_lesson_id)`);
} catch (_) { /* 老库没有这几张表/列时跳过 */ }

// P5-W05 course_series 新字段（仅旧库迁移；新库已在 CREATE TABLE 中定义）
try { db.exec('ALTER TABLE course_series ADD COLUMN difficulty_level INTEGER'); } catch (_) {}
try { db.exec('ALTER TABLE course_series ADD COLUMN age_range_min INTEGER'); } catch (_) {}
try { db.exec('ALTER TABLE course_series ADD COLUMN age_range_max INTEGER'); } catch (_) {}
try { db.exec("ALTER TABLE course_series ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'"); } catch (_) {}
// ⚠️ 2026-09-26 审计：SQLite 的 ALTER TABLE 只支持 RENAME / ADD COLUMN / DROP COLUMN / RENAME COLUMN，
//    `ADD CONSTRAINT` 是语法错、被 catch 吞掉 —— 对「加列时没有 CHECK」的老库，这条约束从来没加上过。
//    新库靠建表 CHECK、重建库靠重建表那块，都不需要它，直接删。
try { db.exec('CREATE INDEX IF NOT EXISTS idx_course_series_difficulty ON course_series(difficulty_level)'); } catch (_) {}
try { db.exec('ALTER TABLE course_series ADD COLUMN price_fen INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
try { db.exec('ALTER TABLE course_series ADD COLUMN validity_days INTEGER NOT NULL DEFAULT 365'); } catch (_) {}
try { db.exec('ALTER TABLE course_series ADD COLUMN estimated_credits_per_person INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
try { db.exec("ALTER TABLE course_series ADD COLUMN grade_range TEXT NOT NULL DEFAULT ''"); } catch (_) {}
try { db.exec("ALTER TABLE course_series ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'CANVAS'"); } catch (_) {}

// P5-W05 course_lessons 新字段（仅旧库迁移；新库已在 CREATE TABLE 中定义）
try { db.exec("ALTER TABLE course_lessons ADD COLUMN lesson_content TEXT NOT NULL DEFAULT ''"); } catch (_) {}
try { db.exec("ALTER TABLE course_lessons ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'CANVAS'"); } catch (_) {}
try { db.exec("ALTER TABLE course_lessons ADD COLUMN classroom_config TEXT NOT NULL DEFAULT '{}'"); } catch (_) {}
try { db.exec("ALTER TABLE course_lessons ADD COLUMN canvas_template_snapshot TEXT NOT NULL DEFAULT '{}'"); } catch (_) {}

// 课包授权有效期：有效期挂在「课包 → 机构」的授权上，平台课包本身不设有效期。
// NULL 表示永久有效；到期后该机构不再看到此课包。
try { db.exec('ALTER TABLE course_assignments ADD COLUMN expires_at TEXT'); } catch (_) {}
try { db.exec('CREATE INDEX IF NOT EXISTS idx_course_assignments_org_expires ON course_assignments(org_id, expires_at)'); } catch (_) {}

// ── P03 机构三列：机构简称 / 机构编码 / 所属区域（2026-09-18 按线框图）─────────────────
// 用词口径（用户 2026-09-18）：平台侧**只有「授权次数」**（总 / 已授权 / 剩余）这一个说法，
// 本文件与本任务新增的代码/注释/接口字段一律按这个口径写。
// 三列都可空：老库先加列、再由下面的回填补号；新库建表时没有这三列，靠这里的 ALTER 补上。
try { db.exec('ALTER TABLE organizations ADD COLUMN short_name TEXT'); } catch (_) {}
try { db.exec('ALTER TABLE organizations ADD COLUMN org_code TEXT'); } catch (_) {}
try { db.exec('ALTER TABLE organizations ADD COLUMN region TEXT'); } catch (_) {}
// 机构编码唯一：用**部分**唯一索引，让还没补号（NULL/空串）的历史机构不互相冲突。
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_organizations_org_code ON organizations(org_code) WHERE org_code IS NOT NULL AND org_code <> ''"); } catch (_) {}

/**
 * 机构编码格式：`ORG` + 至少 4 位序号（ORG0001、ORG0002……；序号超过 9999 后自然变长）。
 * 「可读」= 人能一眼看出是第几家机构；「稳定」= 只与创建顺序有关，**创建后不再变**
 * （见 routes/admin/organizations.js 的 ORG_CODE_IMMUTABLE 守卫）。
 */
/**
 * 下一个可用机构编码：取现有编码里最大的 `ORG<数字>` 再 +1，跳过已占用的。
 * 传入 codes 时用调用方给的快照（创建接口一次事务内连开多家机构时用），不传就现查库。
 *
 * ⚠️ 2026-09-23（RDS 阶段 2）：这个函数的"现查库"分支**不能同步**在 MySQL 上做（真异步驱动）。
 *    做法：mysql 下返回 Promise、sqlite 下同步返回，**调用方一律 `await`**
 *    （`await` 一个非 Promise 是空操作，两种驱动写法一致）。
 *    它是 schema.js 里**唯一**被应用调用的"同步读库辅助函数"——阶段 1 的改造按 6 个原语名做的，
 *    这种"名字不在名单里、内部却读库"的函数当时看不见，是阶段 2 才暴露出来的。
 */
// 存量机构回填：**按 created_at 升序补号**（最早创建的机构拿 ORG0001），只补没有编码的。
// 说明：建表/加列这套语句在每次进程启动时都会执行一遍（server 启动即 import 本文件），
// 所以这里天然幂等 —— 已补齐的不会再动，seed/测试直接 INSERT 的机构下次启动也会被补上。
for (const item of rows("SELECT id FROM organizations WHERE org_code IS NULL OR TRIM(org_code) = '' ORDER BY created_at, id")) {
  q('UPDATE organizations SET org_code=? WHERE id=?', [nextOrgCodeFrom(rows("SELECT org_code FROM organizations WHERE org_code IS NOT NULL AND TRIM(org_code) <> ''").map((r) => r.org_code)), item.id]);
}

// ── 授权次数变更流水（P03-04「授权次数变更记录」页的服务端）──────────────────────────────
// 这是**授权次数（库存账）**：记「平台给机构开的授权次数」和「机构把这些次数授权给学生」的每一次变动；
// 它**不是财务账** —— 财务账是 license_purchase_batches / license_revenue_events（成交金额、收入确认、分摊），
// 两者可以不一致（平台给机构开/调授权次数默认**不生成**许可批次，用户 2026-09-18 未要求联动）。
// 用途：机构详情/课包授权次数页的「变更记录」列表（GET /api/admin/organizations/:id/course-quota-changes）。
//
// ⚠️ 历史数据补不出来：表建好之后**只记新的**，建表之前的开通/调整/授权消耗/撤销一律没有流水。
// 表里刻意**不加外键**（与 license_purchase_batches / license_revenue_events 一致）：
// 课包或授权单被删掉时，这条流水仍要留着（它就是「发生过的事」的证据）。
db.exec(`CREATE TABLE IF NOT EXISTS course_quota_changes (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  series_id TEXT NOT NULL,
  assignment_id TEXT,
  change_type TEXT NOT NULL CHECK (change_type IN ('INITIAL_OPEN','ADD','REDUCE','GRANT_CONSUME','GRANT_REFUND')),
  delta INTEGER NOT NULL,
  quota_total_before INTEGER NOT NULL,
  quota_total_after INTEGER NOT NULL,
  quota_used_before INTEGER NOT NULL,
  quota_used_after INTEGER NOT NULL,
  actor_id TEXT,
  actor_role TEXT,
  reason TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_course_quota_changes_org_created ON course_quota_changes(org_id, created_at DESC, id DESC)');
db.exec('CREATE INDEX IF NOT EXISTS idx_course_quota_changes_org_series ON course_quota_changes(org_id, series_id, created_at DESC, id DESC)');




// P6-A01 member AI credit caps; NULL means unlimited subject to organization balance.
try { db.exec('ALTER TABLE users ADD COLUMN ai_credit_limit INTEGER'); } catch (_) {}
try { db.exec('ALTER TABLE users ADD COLUMN ai_credits_used INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
// P6-A02 personal credit balance（供 VibeCoding 等个人创作使用）；magic_stones 作为余额字段。
// 自由画布 / 自由对话 已按产品决定删除，本表保留给未开始的 VibeCoding。
try { db.exec('ALTER TABLE users ADD COLUMN personal_credits INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
try { db.exec('ALTER TABLE users ADD COLUMN magic_stones INTEGER NOT NULL DEFAULT 0'); } catch (_) {}

// P9-R03 course_series cover_asset_id: link course cover to file_assets for PUBLIC_PLATFORM access
try { db.exec('ALTER TABLE course_series ADD COLUMN cover_asset_id TEXT'); } catch (_) {}
try { db.exec('CREATE INDEX IF NOT EXISTS idx_course_series_cover_asset ON course_series(cover_asset_id) WHERE cover_asset_id IS NOT NULL'); } catch (_) {}

// Personal credit ledger (tracks personal credit changes separately from org ledger)
db.exec(`CREATE TABLE IF NOT EXISTS personal_credit_ledger (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('IN','OUT')),
  type TEXT NOT NULL,
  credits INTEGER NOT NULL CHECK (credits > 0),
  balance_after INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT 'FREE_CANVAS',
  project_id TEXT,
  work_id TEXT,
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
)`);
try { db.exec('CREATE INDEX IF NOT EXISTS idx_pcl_user ON personal_credit_ledger(user_id, created_at DESC)'); } catch (_) {}

// 教学素材分类（TEACHING_ASSET）此前只加进了服务端白名单，没进 file_assets 的 CHECK 约束，
// 导致上传备课资料时触发 CHECK 失败。SQLite 不能直接改 CHECK，按官方推荐重建一次表。
// 幂等：只在旧约束里缺少该分类时执行；PRAGMA foreign_keys 必须在事务外切换，
// 否则 DROP TABLE 会按 ON DELETE CASCADE 连带清空 file_access_grants。
const fileAssetsDdl = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='file_assets'").get()?.sql || '');
if (fileAssetsDdl && !fileAssetsDdl.includes("'TEACHING_ASSET'")) {
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE file_assets_migrated (
      id TEXT PRIMARY KEY,
      owner_type TEXT NOT NULL CHECK (owner_type IN ('PLATFORM','ORG','USER','SYSTEM')),
      owner_org_id TEXT,
      owner_user_id TEXT,
      storage_kind TEXT NOT NULL DEFAULT 'EXTERNAL_URL' CHECK (storage_kind IN ('EXTERNAL_URL','INTERNAL_PROXY','PENDING')),
      storage_url TEXT,
      storage_key TEXT,
      proxy_route TEXT,
      public_path TEXT,
      file_name TEXT NOT NULL,
      mime_type TEXT,
      file_size INTEGER,
      checksum TEXT,
      category TEXT NOT NULL DEFAULT 'GENERAL' CHECK (category IN ('PROMO_MATERIAL','PROMO_COVER','CLIENT_INSTALLER','MEDIA_ASSET','TEACHING_ASSET','GENERAL')),
      visibility TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE','ORG','ASSIGNED_ORGS','PUBLIC_PLATFORM','PUBLIC_RELEASE')),
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACTIVE','DISABLED','REMOVED')),
      review_status TEXT NOT NULL DEFAULT 'NOT_REQUIRED' CHECK (review_status IN ('NOT_REQUIRED','PENDING','APPROVED','REJECTED')),
      expires_at TEXT,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (owner_org_id) REFERENCES organizations(id) ON DELETE CASCADE,
      FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
    )`);
    db.exec('INSERT INTO file_assets_migrated SELECT id,owner_type,owner_org_id,owner_user_id,storage_kind,storage_url,storage_key,proxy_route,public_path,file_name,mime_type,file_size,checksum,category,visibility,status,review_status,expires_at,metadata,created_by,created_at,updated_at FROM file_assets');
    db.exec('DROP TABLE file_assets');
    db.exec('ALTER TABLE file_assets_migrated RENAME TO file_assets');
    db.exec('CREATE INDEX IF NOT EXISTS idx_file_assets_owner ON file_assets(owner_type, owner_org_id, owner_user_id, status)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_file_assets_category_status ON file_assets(category, status, created_at DESC)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_file_assets_visibility ON file_assets(visibility, status)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_file_assets_storage_url ON file_assets(storage_url)');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_file_assets_storage_key ON file_assets(storage_key) WHERE storage_key IS NOT NULL');
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

// ── 生成产物归档队列的索引列（2026-11-11）────────────────────────────────────
// 后台归档原来每 2 秒对 file_assets.metadata 做两次 `LIKE '%..."state":"PENDING"%'`
// 全表扫描；改成独立列 + 索引后，队列只扫未归档的那几行。
// 这些列是**索引/排序用的副本**，metadata.archive 仍是读面与排障的真相；
// 老数据由 generatedAssetArchiveQueue 启动时从 metadata 回填一次。
try { db.exec('ALTER TABLE file_assets ADD COLUMN archive_state TEXT'); } catch (_) {}
try { db.exec('ALTER TABLE file_assets ADD COLUMN archive_priority INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
try { db.exec('ALTER TABLE file_assets ADD COLUMN archive_attempts INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
try { db.exec('ALTER TABLE file_assets ADD COLUMN archive_next_attempt_at TEXT'); } catch (_) {}
db.exec('CREATE INDEX IF NOT EXISTS idx_file_assets_archive_pick ON file_assets(archive_state, archive_priority, created_at)');

// ── VibeCoding 课堂运行时（对话式代码创作 + 受限运行 + 提交点评）────────────────
db.exec(`CREATE TABLE IF NOT EXISTS vibecoding_conversations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  class_id TEXT,
  lesson_id TEXT,
  class_session_id TEXT,
  title TEXT NOT NULL DEFAULT '新的创作对话',
  model TEXT,
  files TEXT NOT NULL DEFAULT '{}',
  entry_file TEXT NOT NULL DEFAULT 'index.html',
  -- 学生进课堂时选的「做什么」：CHAT 对话 / CODE 写代码 / WEB 做网页（取值域见 apps/server/src/routes/vibecoding.js）。
  -- ⚠️ **留空 = 迁移前的老行为**（既能出网页也能出文档），老会话因此零回归；取值在代码里规范化，不加 CHECK。
  mode TEXT,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SUBMITTED','ARCHIVED')),
  last_message_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_vibe_conv_student ON vibecoding_conversations(student_id, last_message_at DESC)');
db.exec('CREATE INDEX IF NOT EXISTS idx_vibe_conv_scope ON vibecoding_conversations(org_id, lesson_id, class_session_id)');

db.exec(`CREATE TABLE IF NOT EXISTS vibecoding_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
  content TEXT NOT NULL DEFAULT '',
  model TEXT,
  status TEXT NOT NULL DEFAULT 'SUCCEEDED' CHECK (status IN ('SUCCEEDED','FAILED','BLOCKED')),
  error_code TEXT,
  credits_charged INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES vibecoding_conversations(id) ON DELETE CASCADE
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_vibe_msg_conversation ON vibecoding_messages(conversation_id, created_at)');

// 产物（artifact）：AI 产出的每一个文件。改成「产物优先」的模型——产物有身份、类型、
// 大小、修订号，聊天里才能画产物卡片、工作台才能按类型切视图；旧的 files JSON 只有一个
// 裸的内容映射，拿不到这些信息。
db.exec(`CREATE TABLE IF NOT EXISTS vibecoding_artifacts (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  message_id TEXT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'text',
  content TEXT NOT NULL DEFAULT '',
  bytes INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES vibecoding_conversations(id) ON DELETE CASCADE
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_vibe_artifact_conversation ON vibecoding_artifacts(conversation_id, updated_at DESC)');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_vibe_artifact_name ON vibecoding_artifacts(conversation_id, name)');
// ── 文档产物的生成插画（PPT 每页配图，2026-09-11）────────────────────────────
// 存 [{slideIndex,prompt,fileId,url}]（失败项带 error）。放在这一列而不是重写 content：
// content 是模型写的规格原文（学生能在「源码」里看懂），不该被平台改写。
try { db.exec('ALTER TABLE vibecoding_artifacts ADD COLUMN generated_images TEXT'); }catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// PPT 实际引用的学生附件图最小集。独立固化后，清空聊天记录不会让产物丢图。
try { db.exec('ALTER TABLE vibecoding_artifacts ADD COLUMN attachment_images TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }

// ── 会话上的「做什么」选项（2026-09-17）──────────────────────────────────────
// 学生进 VibeCoding 时选 对话 / 写代码 / 做网页，它决定系统提示词怎么拼（见 vibecoding.js 的
// lessonSystemMessage）。**留空表示迁移前的老会话**，走老提示词，零回归。
try { db.exec('ALTER TABLE vibecoding_conversations ADD COLUMN mode TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }

// 启动迁移：把旧的 conversations.files JSON 展开成产物行。
// 幂等——已经有产物的会话跳过；旧列保留不读，出问题可以回滚。
// 只迁移真正有内容的会话（空对象说明是新建后从未产出文件）。
{
  const KIND_BY_EXTENSION = { html: 'html', htm: 'html', css: 'css', js: 'js', mjs: 'js', json: 'json', md: 'md', markdown: 'md', svg: 'svg', csv: 'csv', txt: 'text' };
  const pending = db.prepare(
    `SELECT conversation.id AS id, conversation.files AS files, conversation.created_at AS created_at, conversation.updated_at AS updated_at
     FROM vibecoding_conversations conversation
     WHERE conversation.files IS NOT NULL AND conversation.files != '' AND conversation.files != '{}'
       AND NOT EXISTS (SELECT 1 FROM vibecoding_artifacts artifact WHERE artifact.conversation_id = conversation.id)`,
  ).all();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO vibecoding_artifacts(id,conversation_id,message_id,name,kind,content,bytes,revision,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  );
  let migrated = 0;
  for (const item of pending) {
    let files;
    try { files = JSON.parse(item.files); } catch { continue; }
    if (!files || typeof files !== 'object') continue;
    for (const [name, content] of Object.entries(files)) {
      const text = String(content ?? '');
      const extension = String(name).split('.').pop()?.toLowerCase();
      insert.run(
        id('vibeart'), item.id, null, String(name), KIND_BY_EXTENSION[extension] || 'text',
        text, Buffer.byteLength(text), 1, item.created_at || nowIso(), item.updated_at || nowIso(),
      );
      migrated += 1;
    }
  }
  if (migrated) console.log(`[schema] vibecoding: 已把旧工程文件迁移成 ${migrated} 个产物`);
}

db.exec(`CREATE TABLE IF NOT EXISTS vibecoding_runs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'javascript' CHECK (language IN ('javascript','html')),
  entry_file TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','RUNNING','SUCCEEDED','FAILED','TIMEOUT')),
  exit_code INTEGER,
  stdout TEXT NOT NULL DEFAULT '',
  stderr TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER,
  error_code TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  FOREIGN KEY (conversation_id) REFERENCES vibecoding_conversations(id) ON DELETE CASCADE
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_vibe_run_conversation ON vibecoding_runs(conversation_id, created_at DESC)');

// 提交与点评：works 是画布/作品广场专用的（project_id NOT NULL + UNIQUE 且 FK 到 student_projects），
// VibeCoding 会话没有画布项目，所以单独建表，避免把画布链路改出兼容性问题。
db.exec(`CREATE TABLE IF NOT EXISTS vibecoding_submissions (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  client_task_id TEXT NOT NULL DEFAULT '',
  auto_submitted INTEGER NOT NULL DEFAULT 0,
  student_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  class_id TEXT,
  lesson_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  files TEXT NOT NULL DEFAULT '{}',
  transcript TEXT NOT NULL DEFAULT '[]',
  round INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  teacher_comment TEXT,
  reviewed_by TEXT,
  reviewed_at TEXT,
  submitted_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES vibecoding_conversations(id) ON DELETE CASCADE,
  FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_vibe_submission_org ON vibecoding_submissions(org_id, status, submitted_at DESC)');
// VibeCoding 提交的「下架原因」：画布链路有 works.teacher_comment（老师点评功能删除后，它只被
// 下架/驳回写入），而 VibeCoding 这条链路**原本一个字都不记** → 学生不知道作品为什么被撤下来。
// 用户口径（梳理文档第 5 节）：下架原因要**学生可见**。
try { db.exec('ALTER TABLE vibecoding_submissions ADD COLUMN unpublish_reason TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }

db.exec('CREATE INDEX IF NOT EXISTS idx_vibe_submission_student ON vibecoding_submissions(student_id, submitted_at DESC)');
try { db.exec("ALTER TABLE vibecoding_submissions ADD COLUMN entry_file TEXT NOT NULL DEFAULT 'index.html'"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 2026-11-02：判重键再加一维「客户端任务」。
// 背景：一个工作区可以同时有 N 个任务（ZCode session），不同任务各自产出一件作品；
// 当前键只有 (conversation, entry_file)，两个任务都产出 index.html 时会互相覆盖。
// 口径：同一个任务里重复提交 = 覆盖（round+1），不同任务 = 各自成条。
// 老客户端不传 taskId → 空串 → 与改动前完全一致（键退化成 (conversation, entry_file)）。
try { db.exec("ALTER TABLE vibecoding_submissions ADD COLUMN client_task_id TEXT NOT NULL DEFAULT ''"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 2026-11-03：课堂结束后客户端自动补交（autoSubmit）。只标记来源，不改判重键。
try { db.exec('ALTER TABLE vibecoding_submissions ADD COLUMN auto_submitted INTEGER NOT NULL DEFAULT 0'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
// 「一个对话 × 一个任务 × 一份产物」唯一（新库在这里建；老库由下面那次重建表保证）。
// 有了它，同一任务同一产物重复提交走覆盖（round+1），不同产物/不同任务各自成条。
try {
  // 老索引是两列的，必须先让位：否则同名入口跨任务仍会被它挡住（或建新索引时被它误伤）。
  db.exec('DROP INDEX IF EXISTS idx_vibe_submission_conversation_entry');
} catch (error) {
  // 索引不存在/被别处带走都不影响：下面这一条才是唯一性的真实依据。
  if (!String(error?.message || '').includes('no such index')) throw error;
}
try {
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_vibe_submission_conversation_task_entry ON vibecoding_submissions(conversation_id, client_task_id, entry_file)');
} catch (error) {
  // 老库此时还带着列级 UNIQUE(conversation_id)：建索引本身没问题，真出问题留给重建那段处理
  if (!String(error?.message || '').includes('already exists')) throw error;
}
// 提交那一刻的产物清单（[{name,kind,bytes,revision,updatedAt,generatedImages,attachmentImages}]）。
// 作品广场要回答两个问题：「学生交上来的到底是哪一份产物」（种子 index.html 一直躺在里面，
// 按文件名优先挑就会把作品显示成起始页）和「那份文档的配图在哪」。正文仍走 files 快照，
// 这里只存元信息与图片引用（fileId），所以这一列很小。
try { db.exec("ALTER TABLE vibecoding_submissions ADD COLUMN artifacts TEXT NOT NULL DEFAULT '[]'"); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }


// ── 平台管理员二次验证（TOTP + 恢复码）────────────────────────────────────────
// secret 为 base32 明文（与平台现有密钥存储口径一致，不放数据库加密）；恢复码只存 sha256 哈希。
db.exec(`CREATE TABLE IF NOT EXISTS user_mfa_credentials (
  user_id TEXT PRIMARY KEY,
  secret TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ENABLED')),
  recovery_codes TEXT NOT NULL DEFAULT '[]',
  last_totp_counter INTEGER,
  enabled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_user_mfa_status ON user_mfa_credentials(status)');

// ── VibeCoding 作品发布到作品广场 ─────────────────────────────────────────────
// 学生提交时确认展示授权；平台在「平台作品库」决定是否发布到作品广场（share_token 前缀 vbt_）。
// 2026-11-03：课堂结束自动补交（auto_submitted=1）视为已同意展示，发布门禁同样放行。
try { db.exec('ALTER TABLE vibecoding_submissions ADD COLUMN copyright_confirmed_at TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('ALTER TABLE vibecoding_submissions ADD COLUMN copyright_confirmed_by TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('ALTER TABLE vibecoding_submissions ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('ALTER TABLE vibecoding_submissions ADD COLUMN share_token TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('ALTER TABLE vibecoding_submissions ADD COLUMN published_at TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('ALTER TABLE vibecoding_submissions ADD COLUMN published_by TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('ALTER TABLE vibecoding_submissions ADD COLUMN featured_at TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_vibe_submission_share_token ON vibecoding_submissions(share_token) WHERE share_token IS NOT NULL'); }
catch (error) { if (!String(error?.message || '').includes('already exists')) throw error; }

// 一个对话可以**分别提交每一份产物**（2026-09-15 用户口径）：
// 「不需要提交整个作品，而是针对能展示出来的作品来提交」——学生做完一个游戏、一份 PPT，
// 各自有提交按钮，平台后台才能把每一份都发到官网展示。
// 所以唯一性从「一个对话一条」改成「(对话, 产物) 一条」：同一份产物重复提交是覆盖（round+1），
// 不同产物各自成条、各自审核、各自上广场。
// 老库的 conversation_id 上是**列级 UNIQUE**，SQLite 改不了列约束，按官方推荐重建表
// （与 file_assets / works / class_sessions 同一套做法）。幂等：只在旧约束还在时执行。
// ⚠️ 复制列名用 pragma 动态取，不硬编码 —— 硬编码一旦漏列就是**静默丢数据**。
try {
  const submissionDdl = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='vibecoding_submissions'").get()?.sql || '');
  if (submissionDdl.includes('conversation_id TEXT NOT NULL UNIQUE')) {
    const columns = db.prepare("SELECT name FROM pragma_table_info('vibecoding_submissions')").all().map((item) => item.name).join(',');
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`CREATE TABLE vibecoding_submissions_migrated (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        client_task_id TEXT NOT NULL DEFAULT '',
        auto_submitted INTEGER NOT NULL DEFAULT 0,
        student_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        class_id TEXT,
        lesson_id TEXT,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        files TEXT NOT NULL DEFAULT '{}',
        transcript TEXT NOT NULL DEFAULT '[]',
        round INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
        teacher_comment TEXT,
        reviewed_by TEXT,
        reviewed_at TEXT,
        submitted_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        unpublish_reason TEXT,
        entry_file TEXT NOT NULL DEFAULT 'index.html',
        artifacts TEXT NOT NULL DEFAULT '[]',
        copyright_confirmed_at TEXT,
        copyright_confirmed_by TEXT,
        is_public INTEGER NOT NULL DEFAULT 0,
        share_token TEXT,
        published_at TEXT,
        published_by TEXT,
        featured_at TEXT,
        FOREIGN KEY (conversation_id) REFERENCES vibecoding_conversations(id) ON DELETE CASCADE,
        FOREIGN KEY (student_id) REFERENCES users(id) ON DELETE CASCADE
      )`);
      db.exec(`INSERT INTO vibecoding_submissions_migrated (${columns}) SELECT ${columns} FROM vibecoding_submissions`);
      db.exec('DROP TABLE vibecoding_submissions');
      db.exec('ALTER TABLE vibecoding_submissions_migrated RENAME TO vibecoding_submissions');
      db.exec('CREATE INDEX IF NOT EXISTS idx_vibe_submission_org ON vibecoding_submissions(org_id, status, submitted_at DESC)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_vibe_submission_student ON vibecoding_submissions(student_id, submitted_at DESC)');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_vibe_submission_share_token ON vibecoding_submissions(share_token) WHERE share_token IS NOT NULL');
      // ⚠️ 这个复合唯一索引必须在**重建之后**再建一次：DROP TABLE 会把它一起带走。
      // （第一版就是漏了这一步，「同一份产物重复提交」的唯一性实际没生效 —— 迁移验证脚本当场照出来了。）
      // 2026-11-02：判重键升级为 (对话, 客户端任务, 产物)；重建后同样要按新键建。
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_vibe_submission_conversation_task_entry ON vibecoding_submissions(conversation_id, client_task_id, entry_file)');
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch (_) { /* 已回滚 */ }
      throw error;
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }
} catch (error) { if (!String(error?.message || '').includes('already exists')) throw error; }

// ── VibeCoding 聊天附件（学生上传的图片，让模型「看图」）──────────────────────
// 存 [{id,name,url,mime,inline}]：学生上传保持私有，inline 给模型看；发布后的公开读取由作品快照代理控制。
try { db.exec('ALTER TABLE vibecoding_messages ADD COLUMN attachments TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }

// ── VibeCoding 会话置顶（侧栏排序用）─────────────────────────────────────────
try { db.exec('ALTER TABLE vibecoding_conversations ADD COLUMN pinned_at TEXT'); }
catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }

// 2026-09-18：供应商账单两条线整体下线（用户口径）。
// 这里原本建「供应商账户 / 账单导入 / 账单行 / 行与用量的匹配 / 账单事件 / 官方账单快照 /
// 官方账单按模型聚合」七张表及其全部索引，还带一批账号配置列的迁移，已一并删除：
// 上游是逐笔回传实扣金额（REPORTED），账已经在 compute_attempts.upstream_cost_fen 里；
// CSV 手工导入与账单 API 拉取要等「按账期开票」的上游才用得上，属储备能力。
// ⚠️ 故意不写 DROP TABLE：老库里的历史数据保留，只是新库不再建。

// ── 课包「可见范围」从三值改成两值：公开 / 私有（2026-09-16 用户口径）──────────────────────
//
// 口径原话：上架课程广场和仅授权机构这两个选项「意义不大」，定义为**公开**和**私有** ——
// 公开就代表课程广场和授权机构都可以。
//
// ⚠️ 为什么必须重建表：`visibility` 上带的是**列级 CHECK**（三值），而 SQLite 改不了 CHECK
// （与 file_assets / works / class_sessions 那几次同一套做法）。不迁移的话老库上
// `UPDATE ... SET visibility='PUBLIC'` 会被约束直接拒掉。
//
// 映射：ALL_ORGS → PUBLIC、ASSIGNED_ORGS → PUBLIC（两值的区别本来只在「上不上课程广场」，
// 现在合并了）、PRIVATE → PRIVATE 不动。
// 幂等：只在旧约束里还看得见 'ASSIGNED_ORGS' 时执行；执行完 DDL 里就没有它了。
// ⚠️ 新表的列必须把历次 ALTER 加过的都写全（stock_total / per_student_budget_fen /
//    published_content / cu_limit / cover_asset_id）—— 漏一个就是静默丢列。
const seriesDdl = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='course_series'").get()?.sql || '');
if (seriesDdl.includes("'ASSIGNED_ORGS'")) {
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE course_series_migrated (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      cover_image_url TEXT,
      price_fen INTEGER NOT NULL DEFAULT 0,
      validity_days INTEGER NOT NULL DEFAULT 365,
      estimated_credits_per_person INTEGER NOT NULL DEFAULT 0,
      grade_range TEXT NOT NULL DEFAULT '',
      owner_type TEXT NOT NULL DEFAULT 'PLATFORM' CHECK (owner_type IN ('PLATFORM','ORG')),
      org_id TEXT,
      visibility TEXT NOT NULL DEFAULT 'PUBLIC' CHECK (visibility IN ('PUBLIC','PRIVATE')),
      version TEXT NOT NULL DEFAULT '1.0',
      sort INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'PUBLISHED' CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
      marketplace_status TEXT NOT NULL DEFAULT 'NONE',
      marketplace_reward_credits INTEGER NOT NULL DEFAULT 0,
      difficulty_level INTEGER CHECK (difficulty_level BETWEEN 1 AND 5),
      age_range_min INTEGER,
      age_range_max INTEGER,
      tags TEXT NOT NULL DEFAULT '[]',
      delivery_mode TEXT NOT NULL DEFAULT 'CANVAS' CHECK (delivery_mode IN ('CANVAS','VIBECODING')),
      stock_total INTEGER NOT NULL DEFAULT 0,
      per_student_budget_fen INTEGER,
      published_content TEXT,
      cu_limit INTEGER,
      cover_asset_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
    )`);
    db.exec(`INSERT INTO course_series_migrated (
      id, title, description, cover_image_url, price_fen, validity_days, estimated_credits_per_person,
      grade_range, owner_type, org_id, visibility, version, sort, status, marketplace_status,
      marketplace_reward_credits, difficulty_level, age_range_min, age_range_max, tags, delivery_mode,
      stock_total, per_student_budget_fen, published_content, cu_limit, cover_asset_id, created_at, updated_at
    ) SELECT
      id, title, description, cover_image_url, price_fen, validity_days, estimated_credits_per_person,
      grade_range, owner_type, org_id,
      CASE WHEN visibility IN ('ALL_ORGS','ASSIGNED_ORGS') THEN 'PUBLIC' ELSE 'PRIVATE' END,
      version, sort, status, marketplace_status,
      marketplace_reward_credits, difficulty_level, age_range_min, age_range_max, tags, delivery_mode,
      COALESCE(stock_total, 0), per_student_budget_fen, published_content, cu_limit, cover_asset_id,
      created_at, updated_at
    FROM course_series`);
    db.exec('DROP TABLE course_series');
    db.exec('ALTER TABLE course_series_migrated RENAME TO course_series');
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_course_series_platform_title ON course_series(title) WHERE owner_type = 'PLATFORM'");
    db.exec('CREATE INDEX IF NOT EXISTS idx_course_series_versions ON course_series_versions(series_id, created_at DESC)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_course_series_difficulty ON course_series(difficulty_level)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_course_series_cover_asset ON course_series(cover_asset_id) WHERE cover_asset_id IS NOT NULL');
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

// ⚠️ 2026-09-26 全站审计：这里原来有一条"把发布快照里的三值 visibility 洗成两值"的语句 ——
//    但 `course_series_versions` 表**没有 snapshot 列**（只有 id/series_id/version/note/status/…），
//    所以它每次启动都抛 `no such column: snapshot` 并被 catch 吞掉，**一次都没生效过**。
//    读取侧已经做了归一化（normalizeSeriesVisibility：ALL_ORGS/ASSIGNED_ORGS → PUBLIC），
//    数据面不受影响，所以直接删掉这条死语句。

// ── 2026-11-10 普通课池子：许可三账/库存流水加「范围」字段（用户口径 3A）──────────────
// 普通课（S1/S2/S3 共 48 节）的采购批次/收入/库存流水统一标 scope_type='NORMAL'、scope_key='NORMAL'；
// 体验课保持 scope_type='SERIES'、scope_key=系列 id。报表按 scope 汇总即可把普通课合成一条。
for (const [table, columns] of [
  ['license_purchase_batches', ["scope_type TEXT NOT NULL DEFAULT 'SERIES'", 'scope_key TEXT']],
  ['license_revenue_events', ["scope_type TEXT NOT NULL DEFAULT 'SERIES'", 'scope_key TEXT']],
  ['course_quota_changes', ["scope_type TEXT NOT NULL DEFAULT 'SERIES'", 'scope_key TEXT']],
]) {
  for (const column of columns) {
    try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`); }
    catch (error) { if (!String(error?.message || '').includes('duplicate column name')) throw error; }
  }
}
for (const table of ['license_purchase_batches', 'license_revenue_events', 'course_quota_changes']) {
  // 只有「计入普通课池子」的系列归到 NORMAL/NORMAL；体验课与独立课程（成人/商家）都归 SERIES/自身。
  db.exec(`UPDATE ${table} SET
      scope_type = CASE WHEN EXISTS (SELECT 1 FROM course_series s WHERE s.id=${table}.series_id AND s.series_type='NORMAL' AND s.include_in_normal_pool<>0) THEN 'NORMAL' ELSE 'SERIES' END,
      scope_key = CASE WHEN EXISTS (SELECT 1 FROM course_series s WHERE s.id=${table}.series_id AND s.series_type='NORMAL' AND s.include_in_normal_pool<>0) THEN 'NORMAL' ELSE series_id END
    WHERE scope_key IS NULL`);
}
