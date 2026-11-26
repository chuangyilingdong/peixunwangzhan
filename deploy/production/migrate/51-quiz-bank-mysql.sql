-- 51 · 学生「AI答题」题库（2026-11）。
--
-- 背景：平台上传一套面向所有学生的练习题库；与 course_series/course_lessons 完全独立，
--       不受机构授权/课堂名单/老师开课门禁。题目答案只在服务端，学生提交后才返回。
-- 本迁移与 packages/database/src/schema.js 的新增表保持一致。
--
-- 执行（在服务器上）：
--   mysql --defaults-file=/root/.my.cnf -D aild_admin < deploy/production/migrate/51-quiz-bank-mysql.sql
-- 回滚（仅在确认没有线上数据时）：
--   DROP TABLE quiz_level_progress;
--   DROP TABLE quiz_question_progress;
--   DROP TABLE quiz_attempt_answers;
--   DROP TABLE quiz_attempts;
--   DROP TABLE quiz_questions;
--   DROP TABLE quiz_levels;
--   DROP TABLE quiz_packages;

CREATE TABLE IF NOT EXISTS quiz_packages (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  title VARCHAR(255) NOT NULL,
  description MEDIUMTEXT NOT NULL,
  cover_image_url VARCHAR(1024) NULL,
  owner_type VARCHAR(32) NOT NULL DEFAULT 'PLATFORM',
  org_id VARCHAR(255) NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'PUBLISHED',
  level_count INT NOT NULL DEFAULT 0,
  question_count INT NOT NULL DEFAULT 0,
  created_by VARCHAR(255) NULL,
  published_at VARCHAR(64) NULL,
  created_at VARCHAR(64) NOT NULL,
  updated_at VARCHAR(64) NOT NULL,
  KEY idx_quiz_packages_status (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS quiz_levels (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  package_id VARCHAR(64) NOT NULL,
  unit_code VARCHAR(32) NOT NULL,
  product_line VARCHAR(32) NOT NULL DEFAULT '',
  title VARCHAR(255) NOT NULL,
  knowledge_point VARCHAR(255) NOT NULL DEFAULT '',
  sort INT NOT NULL DEFAULT 1,
  status VARCHAR(32) NOT NULL DEFAULT 'PUBLISHED',
  question_count INT NOT NULL DEFAULT 0,
  created_at VARCHAR(64) NOT NULL,
  updated_at VARCHAR(64) NOT NULL,
  UNIQUE KEY uk_quiz_levels_unit (package_id, unit_code),
  KEY idx_quiz_levels_package_sort (package_id, sort)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS quiz_questions (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  package_id VARCHAR(64) NOT NULL,
  level_id VARCHAR(64) NOT NULL,
  type VARCHAR(32) NOT NULL,
  stem MEDIUMTEXT NOT NULL,
  options MEDIUMTEXT NOT NULL,
  answer MEDIUMTEXT NOT NULL,
  explanation MEDIUMTEXT NOT NULL,
  knowledge_point VARCHAR(255) NOT NULL DEFAULT '',
  source_paper VARCHAR(255) NOT NULL DEFAULT '',
  score INT NOT NULL DEFAULT 1,
  sort INT NOT NULL DEFAULT 1,
  status VARCHAR(32) NOT NULL DEFAULT 'PUBLISHED',
  content_hash VARCHAR(64) NOT NULL DEFAULT '',
  created_at VARCHAR(64) NOT NULL,
  updated_at VARCHAR(64) NOT NULL,
  UNIQUE KEY uk_quiz_questions_hash (level_id, content_hash),
  KEY idx_quiz_questions_level_sort (level_id, sort),
  KEY idx_quiz_questions_package_status (package_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS quiz_attempts (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  package_id VARCHAR(64) NOT NULL,
  level_id VARCHAR(64) NULL,
  student_id VARCHAR(255) NOT NULL,
  org_id VARCHAR(255) NOT NULL,
  mode VARCHAR(32) NOT NULL DEFAULT 'SEQUENTIAL',
  status VARCHAR(32) NOT NULL DEFAULT 'IN_PROGRESS',
  question_ids MEDIUMTEXT NOT NULL,
  total_count INT NOT NULL DEFAULT 0,
  answered_count INT NOT NULL DEFAULT 0,
  correct_count INT NOT NULL DEFAULT 0,
  started_at VARCHAR(64) NOT NULL,
  last_activity_at VARCHAR(64) NOT NULL,
  completed_at VARCHAR(64) NULL,
  created_at VARCHAR(64) NOT NULL,
  updated_at VARCHAR(64) NOT NULL,
  KEY idx_quiz_attempts_student_level (student_id, level_id, status, updated_at),
  KEY idx_quiz_attempts_student_package (student_id, package_id, status, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS quiz_attempt_answers (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  attempt_id VARCHAR(64) NOT NULL,
  question_id VARCHAR(64) NOT NULL,
  answer MEDIUMTEXT NOT NULL,
  is_correct TINYINT NOT NULL DEFAULT 0,
  score INT NOT NULL DEFAULT 0,
  question_snapshot MEDIUMTEXT NOT NULL,
  answered_at VARCHAR(64) NOT NULL,
  UNIQUE KEY uk_quiz_attempt_answers (attempt_id, question_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS quiz_question_progress (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  student_id VARCHAR(255) NOT NULL,
  org_id VARCHAR(255) NOT NULL,
  package_id VARCHAR(64) NOT NULL,
  level_id VARCHAR(64) NOT NULL,
  question_id VARCHAR(64) NOT NULL,
  last_answer MEDIUMTEXT NOT NULL,
  last_correct TINYINT NOT NULL DEFAULT 0,
  answered_count INT NOT NULL DEFAULT 0,
  correct_count INT NOT NULL DEFAULT 0,
  wrong_count INT NOT NULL DEFAULT 0,
  last_answered_at VARCHAR(64) NOT NULL,
  mastered_at VARCHAR(64) NULL,
  updated_at VARCHAR(64) NOT NULL,
  UNIQUE KEY uk_quiz_question_progress (student_id, question_id),
  KEY idx_quiz_question_progress_wrong (student_id, package_id, last_correct),
  KEY idx_quiz_question_progress_level (student_id, level_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS quiz_level_progress (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  student_id VARCHAR(255) NOT NULL,
  org_id VARCHAR(255) NOT NULL,
  package_id VARCHAR(64) NOT NULL,
  level_id VARCHAR(64) NOT NULL,
  answered_count INT NOT NULL DEFAULT 0,
  correct_count INT NOT NULL DEFAULT 0,
  total_count INT NOT NULL DEFAULT 0,
  last_attempt_id VARCHAR(64) NULL,
  last_question_id VARCHAR(64) NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'NOT_STARTED',
  completed_at VARCHAR(64) NULL,
  last_answered_at VARCHAR(64) NULL,
  updated_at VARCHAR(64) NOT NULL,
  UNIQUE KEY uk_quiz_level_progress (student_id, level_id),
  KEY idx_quiz_level_progress_package (student_id, package_id, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
