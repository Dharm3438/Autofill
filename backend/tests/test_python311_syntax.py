"""The server runs Python 3.11 (backend/Dockerfile). Newer Pythons accept f-strings that 3.11
refuses, so such code works on a developer's computer and stops the server from starting.
This finds them whatever Python runs the tests."""
import io
import sys
import tokenize
import unittest
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]


def newer_fstrings(source: str) -> list:
    """(line, why) for every f-string whose {} part needs Python 3.12+. Needs 3.12's tokenizer."""
    found = []
    stack = []   # one [delimiter, open brackets] per f-string we are inside
    for tok in tokenize.generate_tokens(io.StringIO(source).readline):
        inside = [delim for delim, depth in stack if depth > 0]   # f-strings whose {} we are in
        if inside:
            if tok.type == tokenize.COMMENT:
                found.append((tok.start[0], "comment"))
            elif "\\" in tok.string:
                found.append((tok.start[0], "backslash"))
            elif any(d in tok.string for d in inside):
                found.append((tok.start[0], "same quotes"))
            elif tok.type == tokenize.NL and any(len(d) == 1 for d in inside):
                found.append((tok.start[0], "line break"))
        if tok.type == tokenize.FSTRING_START:
            stack.append([tok.string.lstrip("rRfFbBuU"), 0])
        elif tok.type == tokenize.FSTRING_END:
            stack.pop()
        elif stack and tok.type == tokenize.OP:
            stack[-1][1] += (tok.string in ("{", "(", "[")) - (tok.string in ("}", ")", "]"))
    return found


@unittest.skipIf(sys.version_info < (3, 12), "Python 3.11 itself refuses to import such code")
class Python311SyntaxTest(unittest.TestCase):
    def test_the_check_finds_them(self):
        for bad in ('f"{x + \'\\n\'}"\n', 'f"{d["a"]}"\n', 'f"{" class=\\"a\\"" if x else 1}"\n', 'f"{\nx}"\n'):
            self.assertTrue(newer_fstrings(bad), bad)
        for good in ('f"{d[\'a\']}\\n"\n', 'f"""{d["a"]}"""\n', 'f"{x:>{w}} {{y}}"\n', '"\\n" + f"{x}"\n'):
            self.assertEqual(newer_fstrings(good), [], good)

    def test_backend_code_runs_on_python_311(self):
        bad = []
        for folder in ("app", "scripts"):
            for path in sorted((BACKEND / folder).rglob("*.py")):
                for line, why in newer_fstrings(path.read_text(encoding="utf-8")):
                    bad.append(f"{path.relative_to(BACKEND)}:{line} ({why} inside an f-string's {{}})")
        self.assertEqual(bad, [])


if __name__ == "__main__":
    unittest.main()
