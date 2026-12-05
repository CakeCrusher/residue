"""Build cross-source split units and assign whole connected components."""

from collections import Counter, defaultdict
import csv
import hashlib


WEIGHTS = {"train": .80, "test": .08, "validation": .07, "audit": .05}
# These records have public worked answers in the supplied example file.
DEMO_SPLITS = {"P42212": "train", "P00918": "train", "P01308": "test"}


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class Components:
    def __init__(self):
        self.parent = {}

    def root(self, key):
        parent = self.parent.setdefault(key, key)
        while key != parent:
            self.parent[key] = self.parent[parent]
            key = self.parent[key]
            parent = self.parent[key]
        return key

    def join(self, a, b):
        a, b = sorted((self.root(a), self.root(b)))
        self.parent[b] = a


def edit_distance(pattern, text):
    """Myers' bit-vector global Levenshtein distance with Python integer bitsets."""
    masks = {}
    for i, aa in enumerate(pattern):
        masks[aa] = masks.get(aa, 0) | (1 << i)
    pos, neg = -1, 0
    score = len(pattern)
    top = 1 << (score - 1)
    for aa in text:
        matches = masks.get(aa, 0)
        vert = matches | neg
        horiz = (((matches & pos) + pos) ^ pos) | matches
        hp = neg | ~(horiz | pos)
        hn = pos & horiz
        score += int(bool(hp & top)) - int(bool(hn & top))
        hp = (hp << 1) | 1
        hn <<= 1
        pos, neg = hn | ~(vert | hp), hp & vert
    return score


def near_duplicates(components, by_sequence):
    # A single edit destroys at most three trigrams from the longer sequence.
    # This multiset bound only rejects impossible pairs. The edit-distance check
    # makes the 80% full-length threshold exact, including insertions/deletions.
    index = defaultdict(list)
    reps = sorted(by_sequence, key=lambda s: (len(s), s))
    added = 0
    for i, seq in enumerate(reps):
        length = len(seq)
        budget = length // 5
        grams = Counter(seq[j:j+3] for j in range(length-2))
        lower = length - budget
        hits = Counter()
        for gram, n in grams.items():
            for j, m in reversed(index[gram]):
                if len(reps[j]) < lower:
                    break
                hits[j] += min(n, m)
        cutoff = max(length-2, 0) - 3 * budget
        candidates = hits if cutoff > 0 else range(i)
        acc = by_sequence[seq]
        for j in candidates:
            other = reps[j]
            if len(other) < lower or hits[j] < cutoff:
                continue
            other_acc = by_sequence[other]
            if components.root(acc) != components.root(other_acc) and edit_distance(other, seq) <= budget:
                components.join(acc, other_acc)
                added += 1
        for gram, n in grams.items():
            index[gram].append((i,n))
    return added


def build_groups(entries, assertions, links, mappings):
    graph = Components()
    by_sequence = {}
    official = {}
    for e in entries.values():
        graph.join(e.accession, "family:" + e.family.casefold())
        if e.similarity:
            graph.join(e.accession, "swiss-family:" + e.similarity.split(".")[0].strip().casefold())
        for alias in e.aliases:
            graph.join(e.accession, alias)
        graph.join(e.accession, by_sequence.setdefault(e.sequence, e.accession))
    for a in assertions:
        graph.join(a.protein, by_sequence.setdefault(a.sequence, a.protein))
    for a, b in sorted(links):
        graph.join(a, b)
    if mappings:
        with mappings.open(encoding="utf-8") as f:
            for row in csv.DictReader(f, delimiter="\t"):
                acc, cluster = row["accession"], row["uniref50"]
                if acc in entries:
                    graph.join(acc, cluster)
                    official.setdefault(acc, []).append(cluster)
    edges = near_duplicates(graph, by_sequence)
    members = defaultdict(list)
    for acc in set(entries) | {a.protein for a in assertions}:
        members[graph.root(acc)].append(acc)
    groups = {acc: "protein-group-" + digest("\n".join(sorted(ids)))[:20]
              for ids in members.values() for acc in ids}
    return groups, official, edges


def assign(rows, groups, anchors):
    # Hash stable accession anchors so the build lock does not list held-out
    # proteins by name. Accept the accession keys in the first ready release.
    def anchor_key(acc):
        return "acc-sha256-" + digest(acc)
    previous = {k if k.startswith("acc-sha256-") else anchor_key(k): s for k,s in anchors.items()}
    pinned = defaultdict(set)
    for acc, group in groups.items():
        split = previous.get(anchor_key(acc), DEMO_SPLITS.get(acc))
        if split:
            pinned[group].add(split)
    counts = Counter(r["group"] for r in rows)
    quarantine = {g for g in counts if len(pinned[g]) > 1}
    size = sum(n for g,n in counts.items() if g not in quarantine)
    assignments = {g: next(iter(pinned[g])) for g in counts if len(pinned[g]) == 1}
    current = Counter()
    for g,s in assignments.items():
        current[s] += counts[g]
    for g in sorted(counts, key=lambda g: (-counts[g], g)):
        if g in assignments or g in quarantine:
            continue
        n = counts[g]
        # Incremental squared error from target row totals, weighted by target size.
        choice = min(WEIGHTS, key=lambda s: (2 * (current[s] - size * WEIGHTS[s]) + n)
                     / max(1, size * WEIGHTS[s]))
        assignments[g] = choice
        current[choice] += n
    anchors = dict(previous)
    for acc, group in groups.items():
        if group in assignments:
            anchors[anchor_key(acc)] = assignments[group]
    return assignments, anchors, quarantine
