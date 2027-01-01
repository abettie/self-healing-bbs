// store が使う式だけを評価する。知らない式は例外にする

export type AttributeValue = Record<string, unknown>;
export type Item = Record<string, AttributeValue>;

export interface Names {
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Item;
}

const TOKEN = /\s*(<=|>=|[=<>+(),]|[#:]?[A-Za-z_][A-Za-z0-9_]*)/y;

const tokenize = (text: string) => {
  const tokens: string[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.trimEnd().length) {
    const match = TOKEN.exec(text);
    if (!match) throw new Error(`扱えない式: ${text}`);
    tokens.push(match[1]!);
  }
  return tokens;
};

const scalar = (value: AttributeValue | undefined): string | number | undefined => {
  if (value === undefined) return undefined;
  if (typeof value.S === 'string') return value.S;
  if (typeof value.N === 'string') return Number(value.N);
  if (typeof value.BOOL === 'boolean') return String(value.BOOL);
  throw new Error(`比較できない値: ${JSON.stringify(value)}`);
};

const reader = (expression: string, { ExpressionAttributeNames, ...input }: Names) => {
  const tokens = tokenize(expression);
  let index = 0;
  const peek = () => tokens[index];
  const next = () => {
    const token = tokens[index];
    if (token === undefined) throw new Error(`式が途中で終わった: ${expression}`);
    index += 1;
    return token;
  };
  const expect = (token: string) => {
    if (next() !== token) throw new Error(`扱えない式: ${expression}`);
  };
  const path = () => {
    const token = next();
    if (token.startsWith(':')) throw new Error(`属性名がない: ${expression}`);
    if (!token.startsWith('#')) return token;
    const name = ExpressionAttributeNames?.[token];
    if (!name) throw new Error(`名前がない: ${token}`);
    return name;
  };
  const value = (token: string) => {
    const found = input.ExpressionAttributeValues?.[token];
    if (!found) throw new Error(`値がない: ${token}`);
    return found;
  };
  return { peek, next, expect, path, value, done: () => index >= tokens.length };
};

export const evaluateCondition = (expression: string, names: Names, item: Item | undefined) => {
  const { peek, next, expect, path, value, done } = reader(expression, names);
  // item がなくても、式は読み進める
  const attribute = () => {
    const name = path();
    return item?.[name];
  };
  const operand = () => (peek()!.startsWith(':') ? value(next()) : attribute());

  const term = (): boolean => {
    const token = peek();
    if (token === '(') {
      next();
      const result = or();
      expect(')');
      return result;
    }
    if (token === 'attribute_exists' || token === 'attribute_not_exists') {
      next();
      expect('(');
      const exists = attribute() !== undefined;
      expect(')');
      return token === 'attribute_exists' ? exists : !exists;
    }
    if (token === 'begins_with') {
      next();
      expect('(');
      const target = scalar(attribute());
      expect(',');
      const prefix = scalar(value(next()));
      expect(')');
      return typeof target === 'string' && target.startsWith(String(prefix));
    }
    const left = scalar(operand());
    const operator = next();
    const right = scalar(operand());
    if (left === undefined || right === undefined) return false;
    switch (operator) {
      case '=':
        return left === right;
      case '<':
        return left < right;
      case '<=':
        return left <= right;
      default:
        throw new Error(`扱えない演算子: ${operator}`);
    }
  };
  // 右辺も必ず読むので、短絡させない
  const and = (): boolean => {
    let result = term();
    while (peek() === 'AND') {
      next();
      const right = term();
      result = result && right;
    }
    return result;
  };
  const or = (): boolean => {
    let result = and();
    while (peek() === 'OR') {
      next();
      const right = and();
      result = result || right;
    }
    return result;
  };

  const result = or();
  if (!done()) throw new Error(`扱えない式: ${expression}`);
  return result;
};

export const applyUpdate = (expression: string, names: Names, item: Item): Item => {
  const { peek, next, expect, path, value, done } = reader(expression, names);
  const result: Item = { ...item };
  const number = (attribute: AttributeValue | undefined) => {
    const found = scalar(attribute);
    if (typeof found !== 'number') throw new Error(`数値でない: ${expression}`);
    return found;
  };
  const operand = (): AttributeValue => {
    if (peek()!.startsWith(':')) return value(next());
    if (peek() === 'if_not_exists') {
      next();
      expect('(');
      const current = item[path()];
      expect(',');
      const fallback = operand();
      expect(')');
      return current ?? fallback;
    }
    const found = item[path()];
    if (!found) throw new Error(`属性がない: ${expression}`);
    return found;
  };
  const clauses: Record<string, () => void> = {
    SET: () => {
      const name = path();
      expect('=');
      let assigned = operand();
      if (peek() === '+') {
        next();
        assigned = { N: String(number(assigned) + number(operand())) };
      }
      result[name] = assigned;
    },
    REMOVE: () => {
      delete result[path()];
    },
    ADD: () => {
      const name = path();
      const added = number(value(next()));
      result[name] = { N: String((item[name] ? number(item[name]) : 0) + added) };
    },
  };

  while (!done()) {
    const keyword = next();
    const clause = clauses[keyword];
    if (!clause) throw new Error(`扱えない句: ${keyword}`);
    clause();
    while (peek() === ',') {
      next();
      clause();
    }
  }
  return result;
};
