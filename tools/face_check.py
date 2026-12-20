#!/usr/bin/env python3
"""How often Lightbox's face suggestions name the right person. Read-only.

    python3 tools/face_check.py            # plain-words report
    python3 tools/face_check.py --json     # the numbers, for comparing models later

It only reads what Lightbox already saved: the faces it found (Caches/Lightbox/faces.json), who you said
they are (state.json: faces you named on the People screen, plus photos tagged with exactly one person
that show exactly one face) and the photo list (Caches/Lightbox/index.json). It changes nothing.

Each known face is judged the way the People screen judges a new face: its likeness to each person's
3 closest reference faces, the best person if that likeness reaches FACE_MATCH. Leave-one-out: the
references it's judged against never include its own photo, and (the stricter, honest version) never
include any photo taken within 2 minutes of it either, since a burst of the same moment is nearly the
same face. The references are rebuilt and cleaned (REF_AGREE) without those photos each time.
"""
import collections
import json
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
HOME = os.path.expanduser("~")
SUPPORT = os.path.join(HOME, "Library/Application Support/Lightbox")
CACHE = os.path.join(HOME, "Library/Caches/Lightbox")
MOMENT = 120        # seconds: photos this close together count as the same moment


def load():
    with open(os.path.join(SUPPORT, "state.json")) as f:
        state = json.load(f)
    with open(os.path.join(CACHE, "faces.json")) as f:
        faces = json.load(f)
    with open(os.path.join(CACHE, "index.json")) as f:
        index = {e["id"]: e for e in json.load(f)}
    return state, faces, index


def settings():
    """FACE_MATCH, REF_AGREE and FAMILY as the server has them, read from its source (not imported: importing
    the server would open its log)."""
    vals = {}
    with open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server.py")) as f:
        for line in f:
            for name in ("FACE_MATCH", "REF_AGREE", "FAMILY"):
                if line.startswith(name + " = "):
                    vals[name] = eval(line.split("=", 1)[1].split("#")[0].strip())
    return vals


def owners(state, faces, index, family):
    """{(photo, face number): who}, the same rules as server.py face_owners()."""
    people = {t for c in state["tagCategories"] if c["name"] == "People" for t in c["tags"]} - {"people", "family"}
    out = {}
    for i, e in index.items():
        c = faces.get(i)
        if not c or len(c["faces"]) != 1:
            continue
        mine = [t for t in e["tags"] if t in people]
        excluded = set(state.get("photoPeople", {}).get(i, ())) | set(state.get("faceNot", {}).get(f"{i}/0", ()))
        if len(mine) == 1 and mine[0] not in excluded:
            out[(i, 0)] = mine[0]
        elif not mine and family in e["tags"] and family not in excluded:
            out[(i, 0)] = family
    tagged = set(out)
    for i, v in state.get("faceNames", {}).items():
        c = faces.get(i)
        if c and c["k"] == v.get("k"):
            for k, n in v["n"].items():
                if int(k) < len(c["faces"]):
                    out[(i, int(k))] = n
                    tagged.discard((i, int(k)))
    return out, people, tagged


def seconds(date):
    if not date:
        return None
    import calendar
    import time
    try:
        return calendar.timegm(time.strptime(date[:19], "%Y-%m-%dT%H:%M:%S"))
    except ValueError:
        return None


def top3(sims):
    if not len(sims):
        return np.nan
    s = np.sort(sims)[::-1][:3]
    return float(s.mean())


def evaluate(strict, threshold=None):
    state, faces, index = load()
    cfg = settings()
    threshold = cfg["FACE_MATCH"] if threshold is None else threshold
    family = cfg["FAMILY"]
    own, people, from_tags = owners(state, faces, index, family)
    vec = {key: np.array(faces[key[0]]["faces"][key[1]], dtype=np.float64) for key in own}
    when = {i: seconds(index[i].get("date")) for i in index}

    by_person = collections.defaultdict(list)       # every reference candidate: (photo, vector)
    for key, who in own.items():
        if who and (who in people or who == family):
            by_person[who].append(key)

    def refs_without(skip):
        """Each person's references, rebuilt as person_refs() would if the photos in skip didn't exist."""
        refs = {}
        for who, keys in by_person.items():
            keys = [k for k in keys if k[0] not in skip]
            if len(keys) >= 4 and who != family:
                X = np.array([vec[k] for k in keys])
                with np.errstate(all="ignore"):
                    S = X @ X.T
                photos = np.array([k[0] for k in keys])
                S[photos[:, None] == photos[None, :]] = -9      # a reference never vouches for itself
                keep = [k for j, k in enumerate(keys) if top3(S[j][S[j] > -9]) >= cfg["REF_AGREE"]]
                keys = keep
            if len(keys) >= 3:
                refs[who] = np.array([vec[k] for k in keys])
        return refs

    results = []
    for key, truth in own.items():
        i = key[0]
        skip = {i}
        if strict and when.get(i) is not None:
            t = when[i]
            skip |= {j for j, tj in when.items() if tj is not None and abs(tj - t) <= MOMENT}
        refs = refs_without(skip)
        with np.errstate(all="ignore"):     # Apple's maths library raises false alarms here
            scores = {who: top3(R @ vec[key]) for who, R in refs.items()}
        best = max(scores, key=scores.get) if scores else None
        guess = best if best and scores[best] >= threshold else None
        extra = sorted(w for w, s in scores.items() if s >= threshold and w != truth and w != guess)
        results.append({"photo": i, "face": key[1], "truth": truth, "guess": guess,
                        "score": round(scores.get(guess, scores.get(best, 0)) if best else 0, 3),
                        "truthScore": round(scores[truth], 3) if truth in scores else None,
                        "judgeable": truth in refs or truth == "", "alsoSuggested": extra,
                        "rel": index[i]["rel"], "fromTags": key in from_tags})
    return results, cfg


def summarize(results):
    per = collections.OrderedDict()
    for r in sorted(results, key=lambda r: r["truth"]):
        p = per.setdefault(r["truth"] or "(someone you don't know)", collections.Counter())
        p["faces"] += 1
        if r["truth"] and not r["judgeable"]:
            p["tooFew"] += 1
        elif r["guess"] == r["truth"]:
            p["right"] += 1
        elif r["guess"]:
            p["wrong"] += 1
        else:
            p["none"] += 1
    named = collections.Counter()
    for r in results:
        if r["guess"]:
            named[r["guess"]] += 1
            if r["guess"] == r["truth"]:
                named[r["guess"] + "|ok"] += 1
    return per, named


def report(strict, loose):
    res, cfg = strict
    per, named = summarize(res)
    judged = [r for r in res if r["judgeable"]]
    known = [r for r in judged if r["truth"]]
    right = sum(r["guess"] == r["truth"] for r in known)
    wrong = sum(bool(r["guess"]) and r["guess"] != r["truth"] for r in judged)
    guesses = sum(bool(r["guess"]) for r in judged)
    none = sum(not r["guess"] for r in known)
    lres = loose[0]
    lknown = [r for r in lres if r["judgeable"] and r["truth"]]
    lright = sum(r["guess"] == r["truth"] for r in lknown)
    print("Face suggestions: how often they name the right person")
    print("=" * 56)
    print(f"Faces whose person is known: {len(res)} ({len(known)} of people with enough reference faces to judge,"
          f" {sum(1 for r in res if r['truth'] == '')} of people you marked as strangers).")
    print(f"Rule: suggest the most alike person if likeness reaches {cfg['FACE_MATCH']}.\n")
    print(f"Strict (no photo from the same 2 minutes as a reference):")
    print(f"  Right name suggested:   {right} of {len(known)} ({100 * right / max(1, len(known)):.0f}%)")
    print(f"  Wrong name suggested:   {wrong} (of {guesses} suggestions made: {100 * (guesses - wrong) / max(1, guesses):.0f}% right)")
    print(f"  No suggestion:          {none} of {len(known)}")
    print(f"Plain leave-one-out (only the photo itself left out): right name for {lright} of {len(lknown)}"
          f" ({100 * lright / max(1, len(lknown)):.0f}%).\n")
    for label, pick in (("from your own tags (one person tagged, one face)", True),
                        ("named by you on the People screen", False)):
        part = [r for r in known if r["fromTags"] == pick]
        ok = sum(r["guess"] == r["truth"] for r in part)
        bad = sum(bool(r["guess"]) and r["guess"] != r["truth"] for r in part)
        print(f"  Faces {label}: right {ok} of {len(part)} ({100 * ok / max(1, len(part)):.0f}%), wrong {bad}")
    print("\nIf the bar were lower (strict): likeness needed · right · wrong")
    for t in (0.40, 0.45, 0.50):
        rr = THRESHOLDS[t]
        kk = [r for r in rr if r["judgeable"] and r["truth"]]
        jj = [r for r in rr if r["judgeable"]]
        print(f"  {t:.2f} · {sum(r['guess'] == r['truth'] for r in kk)} of {len(kk)} · "
              f"{sum(bool(r['guess']) and r['guess'] != r['truth'] for r in jj)}")
    print()
    print("Per person (strict):  faces · right · wrong · nothing · when it says this name, it's right")
    for who, c in sorted(per.items(), key=lambda kv: -kv[1]["faces"]):
        if who.startswith("("):
            continue
        if c["tooFew"] == c["faces"]:
            print(f"  {who:<10} {c['faces']:>4}   too few reference faces to suggest this person")
            continue
        n = named.get(who, 0)
        prec = f"{100 * named.get(who + '|ok', 0) / n:.0f}% of {n}" if n else "never says it"
        print(f"  {who:<10} {c['faces']:>4} · {c['right']:>4} · {c['wrong']:>4} · {c['none']:>4} · {prec}")
    strangers = per.get("(someone you don't know)")
    if strangers:
        print(f"  strangers  {strangers['faces']:>4}   wrongly given a name: {strangers['wrong']}")
    print("\nWorst misses (open in Lightbox):")
    wrongs = sorted((r for r in judged if r["guess"] and r["guess"] != r["truth"]), key=lambda r: -r["score"])
    for r in wrongs[:6]:
        print(f"  said {r['guess']} ({r['score']}) but it's {r['truth'] or 'a stranger'}: "
              f"http://localhost:4747/?photo={r['photo']}  ({r['rel']})")
    nones = sorted((r for r in known if not r["guess"]), key=lambda r: (r["truthScore"] or 0))
    for r in nones[:4]:
        print(f"  no suggestion for {r['truth']} (likeness {r['truthScore']}): "
              f"http://localhost:4747/?photo={r['photo']}  ({r['rel']})")


THRESHOLDS = {}

if __name__ == "__main__":
    strict, loose = evaluate(True), evaluate(False)
    for t in (0.40, 0.45, 0.50):
        THRESHOLDS[t] = evaluate(True, t)[0]
    if "--json" in sys.argv:
        json.dump({"strict": strict[0], "loose": loose[0], "settings": strict[1]}, sys.stdout, indent=1)
    else:
        report(strict, loose)
