// IAM の policy を評価する簡易な処理。テストで使う形だけを扱う
import { evaluate, findBlock, parseTerraform } from './terraform';
import type { Body, Expression, Value } from './terraform';

export interface Statement {
  Sid?: string;
  Effect: 'Allow' | 'Deny';
  Action?: string | string[];
  NotAction?: string | string[];
  Resource: string | string[];
  Condition?: Record<string, Record<string, string | string[]>>;
}

export interface Request {
  action: string;
  resource: string;
  context?: Record<string, string | string[]>;
}

export const list = (value: string | string[] | undefined) =>
  value === undefined ? [] : [value].flat();

export const matches = (pattern: string, value: string) =>
  new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')}$`,
  ).test(value);

const conditionMatches = (operator: string, actual: string[], expected: string[]) => {
  const equals = (value: string) => expected.includes(value);
  switch (operator) {
    case 'StringEquals':
      return actual.length > 0 && actual.every(equals);
    case 'StringLike':
      return actual.length > 0 && actual.every((a) => expected.some((e) => matches(e, a)));
    // key がないと真になる
    case 'ForAllValues:StringEquals':
      return actual.every(equals);
    case 'Null':
      return expected[0] === String(actual.length === 0);
    default:
      throw new Error(operator);
  }
};

export const applies = (statement: Statement, { action, resource, context = {} }: Request) => {
  const actionMatches = statement.NotAction
    ? !list(statement.NotAction).some((pattern) => matches(pattern, action))
    : list(statement.Action).some((pattern) => matches(pattern, action));
  const conditionsMatch = Object.entries(statement.Condition ?? {}).every(([operator, keys]) =>
    Object.entries(keys).every(([key, expected]) =>
      conditionMatches(operator, list(context[key]), list(expected)),
    ),
  );
  return (
    actionMatches &&
    conditionsMatch &&
    list(statement.Resource).some((pattern) => matches(pattern, resource))
  );
};

export const isAllowed = (policy: Statement[], request: Request) => {
  const applied = policy.filter((statement) => applies(statement, request));
  return (
    applied.some(({ Effect }) => Effect === 'Allow') &&
    !applied.some(({ Effect }) => Effect === 'Deny')
  );
};

const strings = (value: Value): string[] => {
  if (typeof value === 'string') return [value];
  if (!Array.isArray(value)) throw new Error('文字列の list でない');
  return value.flatMap(strings);
};

/** data "aws_iam_policy_document" の statement を、評価できる形にする */
export const parsePolicyDocument = (
  terraform: string,
  name: string,
  references: Record<string, string>,
): Statement[] => {
  const document = findBlock(parseTerraform(terraform), 'data', 'aws_iam_policy_document', name);
  const only = (keys: object, allowed: string[]) => {
    const unknown = Object.keys(keys).filter((key) => !allowed.includes(key));
    if (unknown.length > 0) throw new Error(`扱えない項目: ${unknown.join(', ')}`);
  };
  const values = (expression: Expression | undefined) => {
    if (!expression) throw new Error(`項目がない: ${name}`);
    return strings(evaluate(expression, references));
  };

  only(document.attributes, []);
  only(document.blocks, ['statement']);
  return (document.blocks.statement ?? []).map(({ body }: { body: Body }) => {
    only(body.attributes, ['actions', 'resources']);
    only(body.blocks, ['condition']);
    const condition: NonNullable<Statement['Condition']> = {};
    for (const { body: item } of body.blocks.condition ?? []) {
      const [test] = values(item.attributes.test);
      const [variable] = values(item.attributes.variable);
      (condition[test!] ??= {})[variable!] = values(item.attributes.values);
    }
    return {
      Effect: 'Allow' as const,
      Action: values(body.attributes.actions),
      Resource: values(body.attributes.resources),
      ...(body.blocks.condition && { Condition: condition }),
    };
  });
};
