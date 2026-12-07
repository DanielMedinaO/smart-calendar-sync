import type { SmartErrorCode } from './smart-errors';

/** Stages reported while the SchoolPack schedule is being prepared. */
export const SCHEDULE_PROGRESS_STATUSES = ['INITIALIZING_SCHEDULE', 'SCHEDULE_READY'] as const;
export type ScheduleProgressStatus = (typeof SCHEDULE_PROGRESS_STATUSES)[number];

/** Failures of the initialization step; they travel as `errorCode` in a failed response. */
export type ScheduleFailureStatus = Extract<
  SmartErrorCode,
  | 'SCHEDULE_BUTTON_NOT_FOUND'
  | 'SCHEDULE_INITIALIZATION_TIMEOUT'
  | 'AUTHENTICATION_REQUIRED'
  | 'SMART_PAGE_REQUIRED'
>;

export type SchoolPackStatus = ScheduleProgressStatus | ScheduleFailureStatus;
