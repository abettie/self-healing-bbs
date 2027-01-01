import { ConflictError } from '@self-healing-bbs/incident-store';
import type { IncidentAdminStore } from '@self-healing-bbs/incident-store';
import type { createLogger } from '@self-healing-bbs/shared';
import { ApiError, apiError } from '@self-healing-bbs/shared/api';
import type { ApiEnv } from '@self-healing-bbs/shared/api';
import type { Hono } from 'hono';
import { validator } from 'hono/validator';
import { z } from 'zod';

const incidentCursor = z.tuple([z.iso.datetime({ precision: 3 }), z.uuid()]);
const stepCursor = z.string().regex(/^\d{4}$/);

const settingBody = z.discriminatedUnion('enabled', [
  z.strictObject({ enabled: z.literal(true), version: z.int().min(1).nullable() }),
  z.strictObject({ enabled: z.literal(false) }),
]);

const invalidCursor = () => new ApiError(400, 'bad_request', 'cursor が正しくありません');

const incidentNotFound = () =>
  new ApiError(404, 'incident_not_found', 'インシデントが見つかりません');

const parseIncidentCursor = (cursor: string) => {
  const parsed = incidentCursor.safeParse(cursor.split('_'));
  if (!parsed.success) throw invalidCursor();
  const [openedAt, incidentId] = parsed.data;
  return { openedAt, incidentId };
};

const parseStepCursor = (cursor: string) => {
  if (!stepCursor.safeParse(cursor).success) throw invalidCursor();
  return Number(cursor);
};

// ID の形式でないものは、存在しないインシデントと同じに扱う
const parseIncidentId = (value: string) => {
  if (!z.uuid().safeParse(value).success) throw incidentNotFound();
  return value;
};

export const registerOpsRoutes = (
  app: Hono<ApiEnv>,
  { logger, store }: { logger: ReturnType<typeof createLogger>; store: IncidentAdminStore },
): void => {
  app.get('/api/ops/incidents', async (c) => {
    const cursor = c.req.query('cursor');
    const { incidents, next } = await store.listIncidents(
      cursor === undefined ? undefined : parseIncidentCursor(cursor),
    );
    return c.json({ incidents, nextCursor: next && `${next.openedAt}_${next.incidentId}` });
  });

  app.get('/api/ops/incidents/:incidentId', async (c) => {
    const detail = await store.getIncident(parseIncidentId(c.req.param('incidentId')));
    if (!detail) throw incidentNotFound();
    return c.json(detail);
  });

  app.get('/api/ops/incidents/:incidentId/steps', async (c) => {
    const incidentId = parseIncidentId(c.req.param('incidentId'));
    const cursor = c.req.query('cursor');
    const { steps, next } = await store.listSteps(
      incidentId,
      cursor === undefined ? undefined : parseStepCursor(cursor),
    );
    return c.json({ steps, nextCursor: next === null ? null : String(next).padStart(4, '0') });
  });

  app.get('/api/ops/investigation', async (c) => c.json(await store.getControl(new Date())));

  app.put(
    '/api/ops/investigation',
    validator('json', (value) => {
      const parsed = settingBody.safeParse(value);
      if (!parsed.success) throw apiError(400);
      return parsed.data;
    }),
    async (c) => {
      const body = c.req.valid('json');
      const user = c.get('user');
      let setting;
      try {
        setting = await store.setInvestigationEnabled({
          enabled: body.enabled,
          expectedVersion: body.enabled ? body.version : null,
          updatedBy: user.name,
          now: new Date(),
        });
      } catch (error) {
        if (!(error instanceof ConflictError)) throw error;
        throw new ApiError(409, 'conflict', 'ほかの変更と重なりました');
      }
      logger.info('Investigation setting changed', {
        event: 'investigation_setting_changed',
        enabled: setting.enabled,
        userId: user.id,
      });
      return c.json({ setting });
    },
  );
};
