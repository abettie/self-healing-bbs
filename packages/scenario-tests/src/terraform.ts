// infra の .tf のうち、テストが使う形だけを読む。知らない構文と参照は例外にする

export type Value = string | Value[] | { [key: string]: Value };

export interface Block {
  labels: string[];
  body: Body;
}

export interface Body {
  attributes: Record<string, Expression>;
  blocks: Record<string, Block[]>;
}

export type Expression =
  | { type: 'string'; value: string }
  | { type: 'reference'; name: string }
  | { type: 'list'; items: Expression[] }
  | { type: 'for'; variable: string; source: Expression; each: Expression }
  | { type: 'object'; entries: Record<string, Expression> }
  | { type: 'call'; name: string; args: Expression[] }
  | { type: 'other'; text: string };

interface Token {
  kind: 'string' | 'word' | 'symbol';
  text: string;
}

const TOKEN =
  /\s+|#[^\n]*|\/\/[^\n]*|"(?<string>(?:\$\{[^}]*\}|\\.|[^"\\])*)"|(?<word>[A-Za-z0-9_$][A-Za-z0-9_.*-]*(?:\[(?:"[^"]*"|\d+|\*)\](?:\.[A-Za-z0-9_]+)*)*)|(?<symbol>==|!=|<=|>=|=>|&&|\|\||[{}[\]()=,:?!<>+*/-])/y;

const tokenize = (text: string): Token[] => {
  const tokens: Token[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const at = TOKEN.lastIndex;
    const match = TOKEN.exec(text);
    if (!match) throw new Error(`読めない構文: ${text.slice(at, at + 40)}`);
    const { string, word, symbol } = match.groups!;
    if (string !== undefined) tokens.push({ kind: 'string', text: string });
    else if (word !== undefined) tokens.push({ kind: 'word', text: word });
    else if (symbol !== undefined) tokens.push({ kind: 'symbol', text: symbol });
  }
  return tokens;
};

const CLOSERS: Record<string, string> = { '{': '}', '[': ']', '(': ')' };

const parser = (tokens: Token[]) => {
  let index = 0;
  const peek = (offset = 0) => tokens[index + offset];
  const is = (symbol: string, offset = 0) =>
    peek(offset)?.kind === 'symbol' && peek(offset)?.text === symbol;
  const next = () => {
    const token = tokens[index];
    if (!token) throw new Error('構文が途中で終わった');
    index += 1;
    return token;
  };
  const expect = (symbol: string) => {
    const token = next();
    if (token.text !== symbol) throw new Error(`${symbol} がない: ${token.text}`);
  };
  const ends = () => {
    const token = peek();
    if (!token) return true;
    if (token.kind === 'symbol') return [',', '}', ']', ')', ':'].includes(token.text);
    // 次の属性かブロックの始まり
    return is('=', 1) || is('{', 1) || peek(1)?.kind === 'string';
  };

  // 評価しない式は、括弧の対応だけを見て読み飛ばす
  const skip = (): string => {
    const parts: string[] = [];
    const stack: string[] = [];
    // 三項演算子の : では止まらない
    let ternaries = 0;
    while (peek() && (stack.length > 0 || (ternaries > 0 && is(':')) || !ends())) {
      const token = next();
      parts.push(token.text);
      if (token.kind !== 'symbol') continue;
      if (token.text === '?') ternaries += 1;
      if (token.text === ':') ternaries -= 1;
      if (CLOSERS[token.text]) stack.push(CLOSERS[token.text]!);
      else if (stack.at(-1) === token.text) stack.pop();
    }
    return parts.join(' ');
  };

  const primary = (): Expression => {
    const token = next();
    if (token.kind === 'string') return { type: 'string', value: token.text };
    if (token.text === '[') {
      if (peek()?.text === 'for') {
        next();
        const variable = next().text;
        next();
        const source = expression();
        expect(':');
        const each = expression();
        if (!is(']')) skip();
        expect(']');
        return { type: 'for', variable, source, each };
      }
      const items: Expression[] = [];
      while (!is(']')) {
        items.push(expression());
        if (is(',')) next();
      }
      next();
      return { type: 'list', items };
    }
    if (token.text === '{') {
      if (peek()?.text === 'for') {
        index -= 1;
        return { type: 'other', text: skip() };
      }
      const entries: Record<string, Expression> = {};
      while (!is('}')) {
        const key = next().text;
        if (!is('=') && !is(':')) throw new Error(`object の key の後がない: ${key}`);
        next();
        entries[key] = expression();
        if (is(',')) next();
      }
      next();
      return { type: 'object', entries };
    }
    if (token.kind !== 'word') throw new Error(`知らない式: ${token.text}`);
    if (is('(')) {
      next();
      const args: Expression[] = [];
      while (!is(')')) {
        args.push(expression());
        if (is(',')) next();
      }
      next();
      return { type: 'call', name: token.text, args };
    }
    return { type: 'reference', name: token.text };
  };

  function expression(): Expression {
    const start = index;
    const value = primary();
    if (ends()) return value;
    index = start;
    return { type: 'other', text: skip() };
  }

  const body = (): Body => {
    const result: Body = { attributes: {}, blocks: {} };
    while (peek() && !is('}')) {
      const name = next().text;
      if (is('=')) {
        next();
        result.attributes[name] = expression();
        continue;
      }
      const labels: string[] = [];
      while (peek()?.kind === 'string') labels.push(next().text);
      expect('{');
      (result.blocks[name] ??= []).push({ labels, body: body() });
      expect('}');
    }
    return result;
  };

  return body;
};

export const parseTerraform = (text: string): Body => parser(tokenize(text))();

export const findBlock = (body: Body, type: string, ...labels: string[]): Body => {
  const found = body.blocks[type]?.find((block) =>
    labels.every((label, i) => block.labels[i] === label),
  );
  if (!found) throw new Error(`ブロックがない: ${type} ${labels.join(' ')}`);
  return found.body;
};

export const evaluate = (expression: Expression, references: Record<string, Value>): Value => {
  const resolve = (name: string) => {
    const value = references[name];
    if (value === undefined) throw new Error(`知らない参照: ${name}`);
    return value;
  };
  switch (expression.type) {
    case 'string':
      return expression.value.replace(/\$\{([^}]*)\}/g, (_, name: string) => {
        const value = resolve(name);
        if (typeof value !== 'string') throw new Error(`文字列でない参照: ${name}`);
        return value;
      });
    case 'reference':
      return resolve(expression.name);
    case 'list':
      return expression.items.map((item) => evaluate(item, references));
    case 'for': {
      const source = evaluate(expression.source, references);
      if (!Array.isArray(source)) throw new Error('for の対象が list でない');
      return source.map((value) =>
        evaluate(expression.each, { ...references, [expression.variable]: value }),
      );
    }
    case 'object':
      return Object.fromEntries(
        Object.entries(expression.entries).map(([key, item]) => [key, evaluate(item, references)]),
      );
    default:
      throw new Error(`評価できない式: ${expression.type}`);
  }
};
