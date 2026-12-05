"""Choose the strongest nonempty candidate from a fitted readout, for live display."""
import math

import numpy as np


def best_interval(logits, decoder, *, normalize_body=True):
    """Return the score and inclusive bounds of the best nonempty interval."""
    scale = min(1.0, 3.0 / math.sqrt(len(logits))) if normalize_body else 1.0
    body = (logits[:, 0] - decoder.coverage_threshold) * scale
    prefix = np.concatenate(([0.0], np.cumsum(body, dtype=np.float64)))
    starts = decoder.edge_weight * logits[:, 1] - prefix[:-1]
    ends = decoder.edge_weight * logits[:, 2] + prefix[1:] - decoder.open_cost
    scores = np.maximum.accumulate(starts) + ends
    b = int(scores.argmax())
    a = int(starts[:b + 1].argmax())
    return float(scores[b]), (a + 1, b + 1)


def display_candidate(logits, shape_scores, decoder):
    # decode() has already checked shape and finiteness. In point mode use the
    # trained point score. In interval mode optimize the trained endpoint score.
    form = int(np.argmax(shape_scores))
    if form < 2:
        site = int(np.argmax(logits[:, 3])) + 1
        return [(site, site)]
    single = form == 2 and len(shape_scores) == 4
    return [best_interval(logits, decoder, normalize_body=single)[1]]
