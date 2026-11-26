// 平台管理端路由入口：只做鉴权与分发，各业务域在 routes/admin/*.js。
import { platformPermissionForPathname, requirePlatformPermission } from '../lib.js';
import { handleSelf } from './admin/self.js';
import { handleAudit } from './admin/audit.js';
import { handleOrganizations } from './admin/organizations.js';
import { handleCourses } from './admin/courses.js';
import { handleQuizzes } from './admin/quizzes.js';
import { handleUsers } from './admin/users.js';
import { handleAdmins } from './admin/admins.js';
import { handleOverview } from './admin/overview.js';
import { handleMonitor } from './admin/monitor.js';
import { handleWorks } from './admin/works.js';
// 2026-09-18：供应商账单两条线整体下线（用户口径），这两个 admin 路由文件已删除。
import { handleFinancialReporting } from './admin/financialReporting.js'
import { handleClientUpdate } from './admin/clientUpdate.js';
import { handlePlatformSettings } from './admin/platformSettings.js';
import { handleAdminClientFeedback } from './admin/clientFeedback.js';

export async function handleAdmin(ctx) {
  const { pathname, method } = ctx;
  if (!pathname.startsWith('/api/admin/')) return null;
  const platformPermission = platformPermissionForPathname(pathname);
  if (platformPermission) requirePlatformPermission(ctx, platformPermission);
  const part = pathname.slice('/api/admin'.length) || '/';
  { const result = await handleSelf(ctx, part, method); if (result !== null) return result; }
  { const result = await handleAudit(ctx, part, method); if (result !== null) return result; }
  { const result = await handleOrganizations(ctx, part, method); if (result !== null) return result; }
  { const result = await handleCourses(ctx, part, method); if (result !== null) return result; }
  { const result = await handleQuizzes(ctx, part, method); if (result !== null) return result; }
  { const result = await handleUsers(ctx, part, method); if (result !== null) return result; }
  { const result = await handleAdmins(ctx, part, method); if (result !== null) return result; }
  { const result = await handleOverview(ctx, part, method); if (result !== null) return result; }
  { const result = await handleMonitor(ctx, part, method); if (result !== null) return result; }
  { const result = await handleWorks(ctx, part, method); if (result !== null) return result; }
  { const result = await handleFinancialReporting(ctx, part, method); if (result !== null) return result; }
  { const result = await handleClientUpdate(ctx, part, method); if (result !== null) return result; }
  { const result = await handleAdminClientFeedback(ctx, part, method); if (result !== null) return result; }
  { const result = await handlePlatformSettings(ctx, part, method); if (result !== null) return result; }
  return null;
}

export {
  ENROLLMENT_STATUSES,
  ORG_MEMBER_ROLES,
  ORG_TEACHER_PERMISSIONS,
  PAYMENT_STATUSES,
  accessibleLesson,
  accessibleSeries,
  annotationRows,
  appendEnrollmentEvent,
  assertAnnotationNode,
  assertEnrollmentSeat,
  assertNotLastOrgAdmin,
  assertSelfPassword,
  auditListQuery,
  auditQuery,
  auditRow,
  buildOrganizationDetail,
  buildStudentDataExport,
  bumpSeriesVersion,
  contactPayload,
  createMember,
  csvDocument,
  csvFileName,
  enrollmentDate,
  enrollmentRow,
  ensureOrgBilling,
  escapeCsv,
  expireDueEnrollments,
  hasAnyPlatformPermission,
  hasPermission,
  integer,
  lastSuperAdminGuard,
  normalizeCanvasTemplateSnapshot,
  normalizeClassroomConfig,
  normalizeDeliveryMode,
  normalizeEnrollment,
  normalizeWorkPublishRequest,
  occupiedStudentSeats,
  orgAdminRows,
  orgContractMeta,
  orgId,
  orgMemberRow,
  orgUser,
  organizationFilters,
  organizationRow,
  packageSnapshot,
  packageWithSeatUsage,
  platformAdminPermissions,
  platformIssuerName,
  platformUserFilters,
  platformUserRow,
  platformWorkFilters,
  replaceLessonCanvasConfig,
  replaceLessonTeachingMaterials,
  reportResolution,
  setStudentEnrollmentAccess,
  softDeleteStudent,
  // 批次 D：教师数据范围的新落点（课堂口径）。原来这里导出的是按**班级**圈定的 teacherScope，
  // 班级退场后它已删除 —— 教师范围统一走这两个。
  sessionTeacherScope,
  sessionOwnedByTeacherExists,
  userLoginMeta,
  validateMemberPermissions,
  validateMemberPhone,
  validateSeriesForPublishing,
  validateTeacher,
  workInReviewScope,
  workReportInReviewScope,
  workReportRows,
} from './admin/helpers.js';
