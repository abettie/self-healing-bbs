import { DateTime } from '@self-healing-bbs/web-shared';

/** 壊れた日時でも、画面全体を失敗させない */
export const Time = ({ value, seconds }: { value?: string; seconds?: boolean }) =>
  value && !Number.isNaN(Date.parse(value)) ? (
    <DateTime value={value} seconds={seconds} />
  ) : (
    <>不明</>
  );
