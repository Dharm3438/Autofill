"""Fuzzy name search: a misspelt name still finds the customer.

The browser has a copy of the matching rules (`frontend/src/utils/search.js`):
change both together. Both are checked against `tests/fuzzy_search_cases.json`.

How a typed word is matched:
  1. Exact first. A word that is found as typed (the normal "contains" search)
     is used as typed, so "Patil" shows the Patils and not every Patel too.
  2. Only a word that finds nothing is matched fuzzily, and only against names
     and places (city, district, DISCOM office — "Chalisgav" finds Chalisgaon):
       • both sides are spelt the same way first (`normalize`): the ways one
         Marathi name gets written in English — "aa"/"a", "ee"/"i", "oo"/"u",
         "sh"/"s", "th"/"t", "dh"/"d", "bh"/"b", "kh"/"k", "gh"/"g", "ph"/"f",
         "w"/"v", "z"/"j", doubled letters — so "Paatil" = "Patil",
         "Chavhan" ≈ "Chavan";
       • then a few wrong letters are allowed (`allowed_edits`): none for 1-3
         letters, 1 for 4-6, 2 for 7 or more (a swap of two letters counts as 1).
     A partly typed word is compared with the start of each name word too
     ("Ravindr" finds "Ravindra").
  3. Numbers (phone, consumer no, app no) and words with digits are never
     fuzzy: a near-miss there is a different customer.
"""
import re

from ..models.customer import FUZZY_FIELDS, SEARCH_FIELDS, search_words

# Rewrites applied in order, after lower-casing and dropping everything that
# isn't a letter. Long vowels first, then the aspirated consonants.
_REWRITES = (
    ("aa", "a"), ("ee", "i"), ("oo", "u"), ("ou", "u"),
    ("sh", "s"), ("th", "t"), ("dh", "d"), ("bh", "b"), ("kh", "k"),
    ("gh", "g"), ("ph", "f"), ("ck", "k"), ("q", "k"), ("w", "v"), ("z", "j"),
)
_NOT_LETTER = re.compile(r"[^a-z]")
_REPEATS = re.compile(r"(.)\1+")
# A word with any digit is a number / code: exact only.
_HAS_DIGIT = re.compile(r"\d")
# Shortest typed word (after normalize) that may be matched fuzzily.
FUZZY_MIN_LENGTH = 4
# The most names read for one fuzzy search (the user's whole visible list is
# far smaller today; this only keeps a runaway search bounded).
FUZZY_SCAN_LIMIT = 20000


def normalize(text) -> str:
    """One spelling for the ways a name gets written in English."""
    s = _NOT_LETTER.sub("", str(text or "").lower())
    for old, new in _REWRITES:
        s = s.replace(old, new)
    return _REPEATS.sub(r"\1", s)


def allowed_edits(length: int) -> int:
    """Wrong letters allowed for a (normalized) typed word of this length."""
    if length < FUZZY_MIN_LENGTH:
        return 0
    return 1 if length <= 6 else 2


def edit_distance(a: str, b: str, limit: int) -> int:
    """Letters to add / remove / change / swap to turn a into b (optimal string
    alignment). Stops early: anything above `limit` comes back as limit + 1."""
    if abs(len(a) - len(b)) > limit:
        return limit + 1
    prev2 = None
    prev = list(range(len(b) + 1))
    for i in range(1, len(a) + 1):
        cur = [i] + [0] * len(b)
        best = cur[0]
        for j in range(1, len(b) + 1):
            cost = 0 if a[i - 1] == b[j - 1] else 1
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
            if (prev2 is not None and i > 1 and j > 1
                    and a[i - 1] == b[j - 2] and a[i - 2] == b[j - 1]):
                cur[j] = min(cur[j], prev2[j - 2] + 1)
            best = min(best, cur[j])
        if best > limit:
            return limit + 1
        prev2, prev = prev, cur
    return prev[-1]


def can_be_fuzzy(word: str) -> bool:
    """Only letter words long enough are ever matched fuzzily."""
    return not _HAS_DIGIT.search(word or "") and len(normalize(word)) >= FUZZY_MIN_LENGTH


def fuzzy_matches(word: str, text) -> bool:
    """Whether a typed word is close to one of the words of `text` (a name)."""
    w = normalize(word)
    limit = allowed_edits(len(w))
    if not w or not text:
        return False
    for raw in str(text).split():
        token = normalize(raw)
        if not token:
            continue
        if w in token:
            return True
        if edit_distance(w, token, limit) <= limit:
            return True
        # Partly typed: compare with the start of the name word.
        if len(token) > len(w) and edit_distance(w, token[:len(w)], limit) <= limit:
            return True
    return False


def _exact(word: str, fields) -> dict:
    return {"$or": [{f: {"$regex": re.escape(word), "$options": "i"}} for f in fields]}


def _and(*parts: dict) -> dict:
    parts = [p for p in parts if p]
    if not parts:
        return {}
    return parts[0] if len(parts) == 1 else {"$and": parts}


async def search_filter(collection, text: str, *, scope: dict | None = None,
                        fields=SEARCH_FIELDS, name_field: str = "CONSUMER_NAME",
                        fuzzy_fields=None) -> dict:
    """Mongo filter for a search box, with fuzzy names ("" = no filter).

    Every word must match, in any order (same as `search_query`). A word that
    matches nothing among the documents in `scope` (the caller's visibility,
    e.g. `customer_scope(user)`) and can be fuzzy is matched against
    `fuzzy_fields` (default: names and places for the customer search,
    else just `name_field`) in Python instead, and becomes an `_id $in` list —
    so every other filter, sort, page and count keeps working unchanged."""
    words = search_words(text)
    if not words:
        return {}
    scope = scope or {}
    if fuzzy_fields is None:
        fuzzy_fields = FUZZY_FIELDS if fields == SEARCH_FIELDS else (name_field,)
    clauses = []
    names = None   # (_id, [texts]) of everyone in scope, read once when first needed
    for word in words:
        exact = _exact(word, fields)
        if not can_be_fuzzy(word) or await collection.find_one(_and(scope, exact), {"_id": 1}):
            clauses.append(exact)
            continue
        if names is None:
            names = []
            async for doc in collection.find(scope, {f: 1 for f in fuzzy_fields}).limit(FUZZY_SCAN_LIMIT):
                names.append((doc["_id"], [doc.get(f) for f in fuzzy_fields if doc.get(f)]))
        ids = [_id for _id, texts in names if any(fuzzy_matches(word, t) for t in texts)]
        clauses.append({"_id": {"$in": ids}})
    return {"$and": clauses}
