import type { AlarmEvent, AlarmState } from '@self-healing-bbs/incident-store';
import { SafeError } from '@self-healing-bbs/shared';
import { z } from 'zod';

export type Input =
  | { type: 'reconcile' }
  | { type: 'ignored'; alarmName: string; state: AlarmState }
  | { type: 'alarm'; event: AlarmEvent };

const state = z.enum(['OK', 'ALARM', 'INSUFFICIENT_DATA']);

// 時差は "+0000" の形で届く
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:?\d\d)$/;

const reconcile = z.object({ action: z.literal('reconcile') });

const stateChange = z.object({
  'detail-type': z.literal('CloudWatch Alarm State Change'),
  detail: z.object({
    alarmName: z.string(),
    state: z.object({
      value: state,
      timestamp: z
        .string()
        .regex(TIMESTAMP)
        .refine((value) => !Number.isNaN(Date.parse(value))),
    }),
    previousState: z.object({ value: state }).optional(),
  }),
});

export const parseInput = (input: unknown, alarmNames: string[]): Input => {
  if (reconcile.safeParse(input).success) return { type: 'reconcile' };

  const parsed = stateChange.safeParse(input);
  if (!parsed.success) throw new SafeError('unexpected input');
  const { alarmName, state, previousState } = parsed.data.detail;
  if (!alarmNames.includes(alarmName)) throw new SafeError('unknown alarm');

  // 作成直後の INSUFFICIENT_DATA からの OK は、回復ではない
  if (state.value === 'ALARM' || (state.value === 'OK' && previousState?.value === 'ALARM')) {
    const at = new Date(state.timestamp).toISOString();
    return { type: 'alarm', event: { alarmName, state: state.value, at } };
  }
  return { type: 'ignored', alarmName, state: state.value };
};
