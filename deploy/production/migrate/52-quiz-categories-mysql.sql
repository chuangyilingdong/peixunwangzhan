-- 52 · 答题分类（2026-11）。
--
-- 背景：学生答题课包里的「创作 / 编程」两类需要后台可配置，学生端也要有分类筛选，
--       不用一直往下拉。quiz_levels.category_id 指向 quiz_categories；product_line 保留为
--       分类名的副本（导入/改名时一起写，兼容旧代码与 CSV）。
-- 本迁移与 packages/database/src/schema.js 的新增表/列保持一致。
--
-- 执行（在服务器上）：
--   mysql --defaults-file=/root/.my.cnf -D aild_admin < deploy/production/migrate/52-quiz-categories-mysql.sql
-- 回滚（仅在确认没有线上数据时）：
--   ALTER TABLE quiz_levels DROP COLUMN category_id;
--   DROP TABLE quiz_categories;

CREATE TABLE IF NOT EXISTS quiz_categories (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  package_id VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  sort INT NOT NULL DEFAULT 1,
  created_at VARCHAR(64) NOT NULL,
  updated_at VARCHAR(64) NOT NULL,
  UNIQUE KEY uk_quiz_categories_name (package_id, name),
  KEY idx_quiz_categories_sort (package_id, sort)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

ALTER TABLE quiz_levels ADD COLUMN category_id VARCHAR(64) NULL;
CREATE INDEX idx_quiz_levels_category ON quiz_levels(category_id);

-- 从现有 product_line 回填分类；同一课包同一 product_line 只建一条。
INSERT INTO quiz_categories (id, package_id, name, sort, created_at, updated_at)
SELECT CONCAT('quiz_category_', REPLACE(UUID(), '-', '')),
       package_id,
       product_line,
       MIN(sort),
       DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%s.000Z'),
       DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%s.000Z')
FROM quiz_levels
WHERE category_id IS NULL AND product_line <> ''
GROUP BY package_id, product_line;

UPDATE quiz_levels l
JOIN quiz_categories c ON c.package_id = l.package_id AND c.name = l.product_line
SET l.category_id = c.id
WHERE l.category_id IS NULL;
