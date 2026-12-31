export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

/** 全アクション共通のレスポンス */
export interface ApiResult {
  success: boolean;
  message: string;
  /** 失敗の種類。unauthorized = ログインし直しが必要 / basic_auth = 管理画面の Basic 認証が必要 / duplicate = 登録済み /
   *  user_limit = 契約人数の上限 / totp_required = 2段階認証のコードが必要 */
  code?: 'unauthorized' | 'basic_auth' | 'duplicate' | 'user_limit' | 'totp_required';
  [key: string]: unknown;
}

/** POST ボディ。外部からの入力なので、値は必ず str() などで検証してから使う */
export type RequestData = Record<string, unknown>;
