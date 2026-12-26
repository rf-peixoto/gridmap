"""Roll20-style dice expressions: 4d6 + 2 - 1d8, d20, 2d10*2, (1d4+1)*3, 4d6kh3, 2d20kl1."""
import re
import secrets

TOKEN = re.compile(r"\s*(?:(\d*)d(\d+)(?:(kh|kl)(\d+))?|(\d+)|([()+\-*/]))", re.I)
MAX_DICE, MAX_SIDES, MAX_LEN = 100, 1000, 120


class DiceError(ValueError):
    pass


def tokenize(expr):
    pos, out = 0, []
    expr = expr.strip()
    if not expr or len(expr) > MAX_LEN:
        raise DiceError("Empty or too long expression.")
    while pos < len(expr):
        m = TOKEN.match(expr, pos)
        if not m or m.end() == pos:
            raise DiceError(f"Can't read '{expr[pos:pos + 8]}'.")
        pos = m.end()
        if m.group(2):
            n = int(m.group(1) or 1)
            sides = int(m.group(2))
            keep = (m.group(3).lower(), int(m.group(4))) if m.group(3) else None
            if not 1 <= n <= MAX_DICE or not 1 <= sides <= MAX_SIDES:
                raise DiceError("Dice must be 1-100d1-1000.")
            out.append(("dice", n, sides, keep))
        elif m.group(5):
            out.append(("num", int(m.group(5))))
        else:
            out.append(("op", m.group(6)))
    if expr[pos:].strip():
        raise DiceError("Unexpected trailing text.")
    return out


class Parser:
    def __init__(self, tokens):
        self.t, self.i, self.parts = tokens, 0, []

    def peek(self):
        return self.t[self.i] if self.i < len(self.t) else None

    def take(self):
        tok = self.peek()
        self.i += 1
        return tok

    def parse(self):
        v = self.expr()
        if self.peek() is not None:
            raise DiceError("Unexpected token.")
        return v

    # every node returns (value, lo, hi): the value plus the interval of possible outcomes
    def expr(self):
        v = self.term()
        while self.peek() and self.peek()[0] == "op" and self.peek()[1] in "+-":
            op = self.take()[1]
            self.parts.append(op)
            r = self.term()
            v = (v[0] + r[0], v[1] + r[1], v[2] + r[2]) if op == "+" else (v[0] - r[0], v[1] - r[2], v[2] - r[1])
        return v

    def term(self):
        v = self.factor()
        while self.peek() and self.peek()[0] == "op" and self.peek()[1] in "*/":
            op = self.take()[1]
            self.parts.append(op)
            r = self.factor()
            if op == "*":
                prods = [v[1] * r[1], v[1] * r[2], v[2] * r[1], v[2] * r[2]]
                v = (v[0] * r[0], min(prods), max(prods))
            else:
                if r[0] == 0:
                    raise DiceError("Division by zero.")
                divs = [int(a / b) for a in (v[1], v[2]) for b in (r[1], r[2]) if b != 0] or [0]
                v = (int(v[0] / r[0]), min(divs), max(divs))
        return v

    def factor(self):
        tok = self.take()
        if tok is None:
            raise DiceError("Incomplete expression.")
        if tok[0] == "op" and tok[1] == "-":
            self.parts.append("-")
            v = self.factor()
            return (-v[0], -v[2], -v[1])
        if tok[0] == "op" and tok[1] == "(":
            self.parts.append("(")
            v = self.expr()
            if not (self.peek() and self.peek()[0] == "op" and self.peek()[1] == ")"):
                raise DiceError("Missing ).")
            self.take()
            self.parts.append(")")
            return v
        if tok[0] == "num":
            self.parts.append(str(tok[1]))
            return (tok[1], tok[1], tok[1])
        if tok[0] == "dice":
            _, n, sides, keep = tok
            rolls = [secrets.randbelow(sides) + 1 for _ in range(n)]
            kept = rolls
            if keep:
                mode, k = keep
                k = max(0, min(n, k))
                order = sorted(range(n), key=lambda i: rolls[i], reverse=(mode == "kh"))
                keep_idx = set(order[:k])
                kept = [r for i, r in enumerate(rolls) if i in keep_idx]
                shown = ", ".join((str(r) if i in keep_idx else f"~~{r}~~") for i, r in enumerate(rolls))
            else:
                shown = ", ".join(str(r) for r in rolls)
            label = f"{n}d{sides}" + (f"{keep[0]}{keep[1]}" if keep else "")
            self.parts.append(f"{label} [{shown}]")
            self.has_dice = True
            k = min(n, keep[1]) if keep else n
            return (sum(kept), k * 1, k * sides)
        raise DiceError("Unexpected token.")


def roll(expr):
    """Returns (total, detail_string, crit) where crit is 'max', 'min' or None. Raises DiceError on bad input."""
    p = Parser(tokenize(expr))
    p.has_dice = False
    total, lo, hi = p.parse()
    if abs(total) > 10 ** 9:
        raise DiceError("Result too large.")
    crit = None
    if p.has_dice and lo != hi:
        crit = "max" if total == hi else "min" if total == lo else None
    return total, " ".join(p.parts), crit
