// =====================================================
// 無操作による自動ロック
//   Windows 全体の無操作時間を1秒ごとに確認し、残り60秒から予告する。
//   無操作時間が取得できない環境（-1）では、自動ロックしない。
// =====================================================

import { useEffect, useRef, useState } from 'react';
import KioskModule from '../native/KioskModule';

const WARN_SEC = 60;

/** 予告中は残り秒数、それ以外は null を返す */
export function useAutoLock(minutes: number, onLock: () => void): number | null {
  const [remaining, setRemaining] = useState<number | null>(null);
  const lockRef = useRef(onLock);
  lockRef.current = onLock;

  useEffect(() => {
    setRemaining(null);
    if (minutes <= 0) return;
    let done = false;
    let checking = false;
    const id = setInterval(async () => {
      if (checking) return;
      checking = true;
      const idle = await KioskModule.getIdleSeconds().catch(() => -1);
      checking = false;
      if (done || idle < 0) return;
      const left = minutes * 60 - Math.floor(idle);
      if (left <= 0) {
        done = true;
        clearInterval(id);
        lockRef.current();
      } else {
        setRemaining(left <= WARN_SEC ? left : null);
      }
    }, 1000);
    return () => {
      done = true;
      clearInterval(id);
    };
  }, [minutes]);

  return remaining;
}
