// =====================================================
// スマホ承認（PC 側）
//   依頼を作成 → 確認番号を表示 → 結果が出るまでポーリング
// =====================================================

import {
  requestApproval,
  checkApproval,
  cancelApproval,
  APPROVAL_POLL_INTERVAL_MS,
  APPROVAL_TIMEOUT_MS,
  type PcUser,
} from '@pclc/core';

export interface Waiting {
  userName: string;
  matchCode: string;
}

/** 承認されたらユーザーを返す。isCanceled が true になったら依頼を取り消して null を返す */
export async function requestMobileApproval(
  orgCode: string,
  userId: string,
  deviceName: string,
  onWaiting: (w: Waiting) => void,
  isCanceled: () => boolean,
): Promise<PcUser | null> {
  const req = await requestApproval(orgCode, userId, deviceName);
  if (!req.success || !req.requestId) throw new Error(req.message);
  const { requestId } = req;
  onWaiting({ userName: req.userName || userId, matchCode: req.matchCode ?? '--' });

  const deadline = Date.now() + APPROVAL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    for (let t = 0; t < APPROVAL_POLL_INTERVAL_MS && !isCanceled(); t += 250) await sleep(250);
    if (isCanceled()) {
      cancelApproval(orgCode, requestId).catch(() => {});
      return null;
    }

    // 一時的な通信エラーでは待機をやめない
    const res = await checkApproval(orgCode, requestId).catch(() => null);
    if (res?.status === 'approved' && res.token) {
      return {
        userId: res.userId ?? userId,
        userName: res.userName ?? '',
        token: res.token,
        autoLockMinutes: res.autoLockMinutes ?? 0,
      };
    }
    if (res?.status === 'denied') throw new Error('スマホで拒否されました。');
    if (res?.status === 'expired') break;
  }
  throw new Error('時間内に承認されませんでした。もう一度お試しください。');
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
