// =====================================================
// API の型（cloudflare/src/handlers.ts のレスポンスと一致させること）
// =====================================================

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

/** 端末に設定した組織 */
export interface Org {
  code: string;
  name: string;
}

/** PC を利用中のユーザー。token は利用終了の記録に使う */
export interface PcUser {
  userId: string;
  userName: string;
  token: string;
  /** 0 = 自動ロックしない */
  autoLockMinutes: number;
}

export interface BaseResult {
  success: boolean;
  message: string;
  /** unauthorized = ログインし直しが必要 / totp_required = 2段階認証のコードが必要 */
  code?: 'unauthorized' | 'totp_required';
}

export interface OrgInfoResult extends BaseResult {
  orgCode?: string;
  orgName?: string;
}

export interface LoginResult extends BaseResult {
  token?: string;
  userId?: string;
  userName?: string;
  isMaster?: boolean;
  /** 組織の管理者、または管理者に指定されたユーザー */
  isAdmin?: boolean;
  autoLockMinutes?: number;
}

export interface RequestApprovalResult extends BaseResult {
  requestId?: string;
  userName?: string;
  /** PC とスマホで見比べる2桁の番号 */
  matchCode?: string;
}

export interface CheckApprovalResult extends BaseResult {
  status?: ApprovalStatus;
  token?: string;
  userId?: string;
  userName?: string;
  autoLockMinutes?: number;
}

export interface ApprovalRequest {
  requestId: string;
  userId: string;
  userName: string;
  deviceName: string;
  matchCode: string | null;
  status: ApprovalStatus;
  createdAt: string;
}

export interface ListRequestsResult extends BaseResult {
  requests?: ApprovalRequest[];
}

export interface LogEntry {
  timestamp: string;
  userId: string;
  userName: string;
  action: string;
}

export interface GetLogsResult extends BaseResult {
  logs?: LogEntry[];
}
