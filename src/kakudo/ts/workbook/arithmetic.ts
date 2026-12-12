type Scalar = number | boolean;
type Operator = [precedence: number, apply: (left: Scalar, right: Scalar) => Scalar, rightAssociative?: boolean];

const operators = new Map<string, Operator>([
  ['||', [1, (a, b) => a || b]],
  ['&&', [2, (a, b) => a && b]],
  ['|', [3, (a, b) => Number(a) | Number(b)]],
  ['&', [4, (a, b) => Number(a) & Number(b)]],
  ['=', [5, (a, b) => Number(a) === Number(b)]],
  ['==', [5, (a, b) => Number(a) === Number(b)]],
  ['===', [5, (a, b) => a === b]],
  ['<>', [5, (a, b) => Number(a) !== Number(b)]],
  ['!=', [5, (a, b) => Number(a) !== Number(b)]],
  ['!==', [5, (a, b) => a !== b]],
  ['<', [6, (a, b) => Number(a) < Number(b)]],
  ['<=', [6, (a, b) => Number(a) <= Number(b)]],
  ['>', [6, (a, b) => Number(a) > Number(b)]],
  ['>=', [6, (a, b) => Number(a) >= Number(b)]],
  ['+', [7, (a, b) => Number(a) + Number(b)]],
  ['-', [7, (a, b) => Number(a) - Number(b)]],
  ['*', [8, (a, b) => Number(a) * Number(b)]],
  ['/', [8, (a, b) => Number(a) / Number(b)]],
  ['**', [9, (a, b) => Number(a) ** Number(b), true]],
  ['^', [9, (a, b) => Number(a) ** Number(b), true]],
]);

const NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

export function evaluateArithmetic(expression: string): Scalar | string {
  const tokens = expression.match(/\d+(?:\.\d*)?(?:e[+-]?\d+)?|\.\d+(?:e[+-]?\d+)?|===|!==|==|!=|<=|>=|<>|\*\*|&&|\|\||[^\s]/gi) ?? [];
  if (tokens.some((token) => !NUMBER.test(token) && !operators.has(token) && !['(', ')', '!'].includes(token))) {
    return '#UNSUPPORTED';
  }

  let index = 0;

  function operand(): Scalar {
    const token = tokens[index++];
    if (NUMBER.test(token ?? '')) return Number(token);
    if (token === '+') return Number(operand());
    if (token === '-') return -Number(operand());
    if (token === '!') return !operand();
    if (token === '(') {
      const value = operation(1);
      if (tokens[index++] === ')') return value;
    }
    throw new SyntaxError('Expected a number or parenthesized expression');
  }

  function operation(minimum: number): Scalar {
    let left = operand();
    for (;;) {
      const operator = operators.get(tokens[index]);
      if (!operator || operator[0] < minimum) return left;
      const [precedence, apply, rightAssociative] = operator;
      index += 1;
      left = apply(left, operation(precedence + (rightAssociative ? 0 : 1)));
    }
  }

  try {
    const result = operation(1);
    return index === tokens.length && Number.isFinite(Number(result)) ? result : '#VALUE!';
  } catch {
    return '#VALUE!';
  }
}
