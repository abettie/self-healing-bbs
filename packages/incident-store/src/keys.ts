// 2 つの store が共有する、インシデント table の key
export const INDEX_PARTITION = 'INCIDENTS';
export const CONTROL = 'CONTROL';

// IAM の dynamodb:LeadingKeys は partition key しか絞れないので、管理 API に書かせる設定は専用の pk にする
export const settingsKey = { pk: 'SETTINGS', sk: 'INVESTIGATION' };
export const usageKey = (month: string) => ({ pk: CONTROL, sk: `USAGE#${month}` });
export const incidentPk = (incidentId: string) => `INC#${incidentId}`;
export const metaKey = (incidentId: string) => ({ pk: incidentPk(incidentId), sk: 'META' });
