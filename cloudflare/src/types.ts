export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

/** 全アクション共通のレスポンス */
export interface ApiResult {
  success: boolean;
  message: string;
  /** 失敗の種類。unauthorized = ログインし直しが必要 */
  code?: 'unauthorized';
  [key: string]: unknown;
}

/** POST ボディ。外部からの入力なので、値は必ず str() などで検証してから使う */
export type RequestData = Record<string, unknown>;
