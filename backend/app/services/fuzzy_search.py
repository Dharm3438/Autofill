"""Search that forgives spelling: "Chaudhary" finds Chaudhari, Choudhari and
Chowdhary; "Vimbai" finds Vimalbai.

The browser has a copy of the matching rules (`frontend/src/utils/search.js`):
change both together. Both are checked against `tests/fuzzy_search_cases.json`.

How a typed word is matched:
  1. Exactly, as before: the word appears in the name, phone, consumer no,
     app nos, city, district or DISCOM office ("contains", case ignored).
  2. AND, always, by spelling, against names and places only:
       • both sides get one spelling first (`normalize`), the ways an Indian
         name gets written in English: y/i ("Chaudhary"/"Chaudhari"), au/ou/ow/o
         ("Choudhari"/"Chowdhary"), ai/ei/e ("Shaikh"/"Shekh"), ksh/x
         ("Lakshmi"/"Laxmi"), dny/gy ("Dnyaneshwar"/"Gyaneshwar"), an "h"
         after a consonant ("Jadhav"/"Jadav"), sh/s, w/v, z/j, ph/f, q/k,
         long vowels, doubled letters, a vowel at the end ("Rama"/"Ram");
       • endings -bai, -tai, -rao, -bhau, -bhai, -ben, -saheb also count
         on their own ("Vimbai" → "vim" + bai, which starts "Vimal" + bai);
       • a few names spelt quite differently are one (`ALIASES`: Mohd /
         Mohammad, Syed / Sayyad, Sk / Shaikh);
       • then a few wrong letters are allowed in the spelling (`allowed_edits`:
         none up to 3 letters, 1 for 4-6, 2 for 7 or more; a swap counts as 1),
         but the first letter must agree ("Chavan" never pulls in every
         "Pavan"). Kept tight on purpose: Santosh ≠ Sandesh, Sunita ≠ Sangita.
     A partly typed word is compared with the start of each name word too.
  3. Numbers (phone, consumer no, app no) and words with digits are never
     fuzzy: a near-miss there is a different customer.

Results that match only by spelling are "similar": the Customers and
Installations lists put every exact match first, then the similar ones
(`SearchPlan.exact` lets them split the two), and mark those rows.

Speed: the names and places are read once as their distinct values (one
aggregation, kept for `VOCAB_TTL` seconds), each distinct word is compared
once (rapidfuzz, C), and the result goes back to MongoDB as `$in` lists — one
query, every other filter, sort, page and count unchanged.
"""
import re
import time
from dataclasses import dataclass
from functools import lru_cache

from rapidfuzz.distance import OSA

from ..models.customer import FUZZY_FIELDS, SEARCH_FIELDS, search_words
from .serial_search import serial_conditions

# Rewrites applied in order, after lower-casing and dropping everything that
# isn't a letter. Same list, same order in search.js.
_REWRITES = tuple((re.compile(a), b) for a, b in (
    (r"ksh|x", "ks"),                    # Lakshmi / Laxmi
    (r"chh", "ch"),                      # Chhaya / Chaya
    (r"dny|gny|jny", "gy"),              # Dnyaneshwar / Gyaneshwar
    (r"ph", "f"), (r"q", "k"), (r"w", "v"), (r"z", "j"),
    (r"([kgcjtdpb])h", r"\1"),           # Bhosale / Bosale, Jadhav / Jadav, Chavan / Cavan
    (r"sh", "s"),                        # Shinde / Sinde
    (r"y", "i"),                         # Chaudhary / Chaudhari, Sayed / Saied
    (r"ee|ii", "i"), (r"oo|uu", "u"), (r"aa", "a"),
    (r"au|ou|ov(?=[^aeiou]|$)", "o"),    # Chaudhari / Choudhari / Chowdhari
    (r"ai|ei|ae", "e"),                  # Shaikh / Sheikh / Shekh
    (r"ao$", "av"),                      # Jadhao / Jadhav
    (r"n(?=[bp])", "m"),                 # Sanbhaji / Sambhaji
    (r"(.)\1+", r"\1"),                  # Sayyad / Sayad
    (r"(?<=..)[aeiou]$", ""),            # Rama / Ram, Chaudhari / Chaudhar
))
# An ending that also counts as a word of its own ("Vimalbai" = "Vimal" + bai).
SUFFIXES = ("bai", "tai", "rao", "bhau", "bhai", "ben", "saheb")
# Short forms and spellings too far apart for the rules (lower-case, as typed).
ALIASES = {
    "md": "mohammad", "mohd": "mohammad", "mohmd": "mohammad", "mohmad": "mohammad",
    "syed": "sayyad", "saiyed": "sayyad", "sk": "shaikh", "shk": "shaikh",
}
_NOT_LETTER = re.compile(r"[^a-z]")
_LETTER_RUNS = re.compile(r"[a-z]+")
# A word with any digit is a number / code: exact only.
_HAS_DIGIT = re.compile(r"\d")
# Shortest spelling (after normalize) matched by sound; fewer letters are exact only.
FUZZY_MIN_LENGTH = 3
# Seconds the distinct names / places are kept (a customer added meanwhile is
# still found by an exact search at once).
VOCAB_TTL = 30
_vocab_cache: dict = {}


def normalize(text) -> str:
    """One spelling for the ways a name gets written in English."""
    s = _NOT_LETTER.sub("", str(text or "").lower())
    for pattern, new in _REWRITES:
        s = pattern.sub(new, s)
    return s


def allowed_edits(length: int) -> int:
    """Wrong letters allowed for a (normalized) typed word of this length."""
    if length < 4:
        return 0
    return 1 if length <= 6 else 2


def edit_distance(a: str, b: str, limit: int) -> int:
    """Letters to add / remove / change / swap to turn a into b (optimal string
    alignment). Anything above `limit` comes back as limit + 1."""
    return OSA.distance(a, b, score_cutoff=limit)


@lru_cache(maxsize=100_000)
def word_variants(word: str) -> tuple:
    """(spelling of the whole word, spelling without its -bai / -rao… ending or "")."""
    w = _NOT_LETTER.sub("", word.lower())
    w = ALIASES.get(w, w)
    stem = ""
    for suf in SUFFIXES:
        if w.endswith(suf) and len(w) - len(suf) >= 3:
            stem = normalize(w[:-len(suf)])
            break
    return normalize(w), stem


def _close(t: str, n: str) -> bool:
    """Typed spelling t vs a name word's spelling n."""
    if not t or not n:
        return False
    if t == n:
        return True
    if len(t) < FUZZY_MIN_LENGTH:
        return False
    if n.startswith(t) or (len(t) >= 4 and t in n):
        return True
    limit = allowed_edits(len(t))
    if not limit or t[0] != n[0]:
        return False
    if edit_distance(t, n, limit) <= limit:
        return True
    # Partly typed: compare with the start of the name word.
    return len(n) > len(t) and edit_distance(t, n[:len(t)], limit) <= limit


@lru_cache(maxsize=200_000)
def word_matches(typed: str, name_word: str) -> bool:
    """Whether one typed word is close to one word of a name."""
    t_whole, t_stem = word_variants(typed)
    n_whole, n_stem = word_variants(name_word)
    if _close(t_whole, n_whole) or _close(t_whole, n_stem):
        return True
    # "Vimbai" (vim + bai) vs "Vimalbai" (vimal + bai): the stems.
    return bool(t_stem and n_stem) and _close(t_stem, n_stem)


def can_be_fuzzy(word: str) -> bool:
    """Only letter words long enough are ever matched by spelling."""
    if not word or _HAS_DIGIT.search(word):
        return False
    w = _NOT_LETTER.sub("", word.lower())
    return w in ALIASES or len(normalize(w)) >= FUZZY_MIN_LENGTH


def fuzzy_matches(word: str, text) -> bool:
    """Whether a typed word is close to one of the words of `text` (a name)."""
    if not text or not can_be_fuzzy(word):
        return False
    return any(word_matches(word, w) for w in _LETTER_RUNS.findall(str(text).lower()))


def _exact(word: str, fields) -> dict:
    return {"$or": [{f: {"$regex": re.escape(word), "$options": "i"}} for f in fields]}


def _and(*parts: dict) -> dict:
    parts = [p for p in parts if p]
    if not parts:
        return {}
    return parts[0] if len(parts) == 1 else {"$and": parts}


def forget_search_vocab() -> None:
    _vocab_cache.clear()


async def _vocabulary(collection, scope: dict, fields) -> dict:
    """{field: distinct values} of everyone in scope (one aggregation)."""
    name = getattr(collection, "full_name", None)   # motor; test doubles aren't cached
    key = (name, tuple(fields), repr(sorted(scope.items(), key=lambda kv: kv[0])))
    hit = _vocab_cache.get(key) if name else None
    if hit and time.monotonic() - hit[0] < VOCAB_TTL:
        return hit[1]
    pipeline = [{"$match": scope}] if scope else []
    pipeline.append({"$group": {"_id": None, **{f"f{i}": {"$addToSet": f"${f}"} for i, f in enumerate(fields)}}})
    out = (await collection.aggregate(pipeline).to_list(length=1) or [{}])[0]
    vocab = {f: [v for v in (out.get(f"f{i}") or []) if isinstance(v, str) and v] for i, f in enumerate(fields)}
    if name:
        if len(_vocab_cache) > 50:
            _vocab_cache.clear()
        _vocab_cache[key] = (time.monotonic(), vocab)
    return vocab


def _similar_values(word: str, vocab: dict) -> dict:
    """{field: values matching `word` by spelling but not containing it as typed}."""
    low = word.lower()
    out = {}
    for field, values in vocab.items():
        hits = [v for v in values
                if low not in v.lower() and any(word_matches(word, w) for w in _LETTER_RUNS.findall(v.lower()))]
        if hits:
            out[field] = hits
    return out


@dataclass
class SearchPlan:
    """filter: every match (exact or by spelling). exact: only the exact
    matches, or None when the spelling found nobody more. serial_texts: what a
    row's serial numbers were searched for (`serial_search.serial_matches`)."""
    filter: dict
    exact: dict | None = None
    serial_texts: tuple = ()


async def search_plan(collection, text: str, *, scope: dict | None = None,
                      fields=SEARCH_FIELDS, name_field: str = "CONSUMER_NAME",
                      fuzzy_fields=None, serials: bool = False) -> SearchPlan:
    """The search box as Mongo filters ("" = no filter).

    Every word must match, in any order (same as `search_query`), either as
    typed or by spelling against `fuzzy_fields` (default: names and places for
    the customer search, else just `name_field`). `scope` = what the caller may
    see (e.g. `customer_scope(user)`): only those names are read. `serials`
    also looks in the inverter / panel serial numbers (services/serial_search.py)."""
    words = search_words(text)
    if not words:
        return SearchPlan({})
    if fuzzy_fields is None:
        fuzzy_fields = FUZZY_FIELDS if fields == SEARCH_FIELDS else (name_field,)
    vocab = None
    clauses, exact_clauses = [], []
    similar = False
    for word in words:
        exact = _exact(word, fields)
        if serials:
            exact["$or"] += serial_conditions(word)
        exact_clauses.append(exact)
        if not can_be_fuzzy(word):
            clauses.append(exact)
            continue
        if vocab is None:
            vocab = await _vocabulary(collection, scope or {}, fuzzy_fields)
        hits = _similar_values(word, vocab)
        if not hits:
            clauses.append(exact)
            continue
        similar = True
        clauses.append({"$or": exact["$or"] + [{f: {"$in": vals}} for f, vals in hits.items()]})
    found, exact_filter = {"$and": clauses}, {"$and": exact_clauses}
    texts = ()
    if serials:
        texts = tuple(words)
        # A serial typed with spaces ("DEMO13626 CVO 450") is one number.
        if len(words) > 1 and (whole := serial_conditions(text)):
            texts += (text,)
            found = {"$or": [found, *whole]}
            exact_filter = {"$or": [exact_filter, *whole]}
    return SearchPlan(found, exact_filter if similar else None, texts)


async def similar_ids(collection, query: dict, plan: SearchPlan) -> set:
    """Ids of the documents matching `query` (which includes `plan.filter`)
    only through a similar spelling: listed after the exact matches and
    marked `similar`. Empty when the spelling found nobody more."""
    if not plan.exact:
        return set()
    q = {"$and": [query, {"$nor": [plan.exact]}]} if query else {"$nor": [plan.exact]}
    return {d["_id"] async for d in collection.find(q, {"_id": 1})}


async def page_exact_first(collection, query: dict, plan: SearchPlan, sort, skip: int, limit: int,
                           projection=None) -> list:
    """One page of `query` in `sort` order, exact matches first, then those
    found only by a similar spelling (each document carries `_similar`)."""
    parts = [(query, False)]
    if plan.exact:
        parts = [({"$and": [query, plan.exact]}, False), ({"$and": [query, {"$nor": [plan.exact]}]}, True)]
    out = []
    for i, (q, similar) in enumerate(parts):
        if len(out) >= limit:
            break
        if i < len(parts) - 1:
            n = await collection.count_documents(q)
            if skip >= n:
                skip -= n
                continue
        cursor = collection.find(q, projection).sort(sort).skip(skip).limit(limit - len(out))
        out += [{**d, "_similar": similar} async for d in cursor]
        skip = 0
    return out


def similar_last(rows: list, ids: set, key: str = "id") -> list:
    """Rows found only by a similar spelling moved after the rest (order
    otherwise kept) and marked `similar: True`. `ids` from `similar_ids`."""
    if not ids:
        return rows
    ids = {str(i) for i in ids}
    for r in rows:
        if str(r.get(key)) in ids:
            r["similar"] = True
    return sorted(rows, key=lambda r: bool(r.get("similar")))


async def search_filter(collection, text: str, **kwargs) -> dict:
    """Mongo filter for a search box, spelling forgiven ("" = no filter).
    See `search_plan` (which also tells exact matches from similar ones)."""
    return (await search_plan(collection, text, **kwargs)).filter
