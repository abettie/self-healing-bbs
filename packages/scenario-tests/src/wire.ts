// AWS の応答の形式

export type Protocol = 'json' | 'rest-json' | 'query' | 'rest-xml';

export class AwsError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: object;

  constructor(status: number, code: string, message: string, extra: object = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export interface Reply {
  status: number;
  headers: Record<string, string>;
  body: string;
}

const escapeXml = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

// list は同じ名前の要素を並べる。member などの名前は、呼び出し側が key にする
export const toXml = (value: object): string =>
  Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .flatMap(([key, item]) =>
      [item as unknown].flat().map((entry) => {
        const inner =
          typeof entry === 'object' && entry !== null ? toXml(entry) : escapeXml(String(entry));
        return `<${key}>${inner}</${key}>`;
      }),
    )
    .join('');

const REQUEST_ID = '00000000-0000-4000-8000-000000000000';

const reply = (status: number, type: string, body: string, headers = {}): Reply => ({
  status,
  headers: { 'content-type': type, 'x-amzn-requestid': REQUEST_ID, ...headers },
  body,
});

export const success = (protocol: Protocol, data: object | string, status = 200): Reply => {
  if (typeof data === 'string') return reply(status, 'text/plain; charset=utf-8', data);
  if (protocol === 'json') return reply(status, 'application/x-amz-json-1.0', JSON.stringify(data));
  if (protocol === 'rest-json') return reply(status, 'application/json', JSON.stringify(data));
  return reply(status, 'text/xml', `<?xml version="1.0" encoding="UTF-8"?>${toXml(data)}`);
};

export const failure = (protocol: Protocol, service: string, error: AwsError): Reply => {
  const { status, code, message, extra } = error;
  if (protocol === 'json') {
    return reply(
      status,
      'application/x-amz-json-1.0',
      JSON.stringify({ __type: code, message, ...extra }),
    );
  }
  if (protocol === 'rest-json') {
    return reply(status, 'application/json', JSON.stringify({ message, ...extra }), {
      'x-amzn-errortype': code,
    });
  }
  const detail = { Type: 'Sender', Code: code, Message: message };
  const body =
    service === 's3'
      ? { Error: detail }
      : { ErrorResponse: { Error: detail, RequestId: REQUEST_ID } };
  return reply(status, 'text/xml', toXml(body));
};
