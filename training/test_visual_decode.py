import math
import unittest
from types import SimpleNamespace

import numpy as np

from .visual_decode import best_interval, display_candidate


class VisualDecodeTest(unittest.TestCase):
    settings = SimpleNamespace(coverage_threshold=0.4, edge_weight=0.7, open_cost=2.0)

    def test_best_scored_interval_agrees_with_enumeration_even_below_zero(self):
        rng = np.random.default_rng(91)
        for n in (1, 4, 11, 17):
            for offset in (-8., 0., 2.):
                logits = rng.normal(size=(n, 4)) + offset
                for normalized in (True, False):
                    score, span = best_interval(logits, self.settings, normalize_body=normalized)
                    scale = min(1., 3. / math.sqrt(n)) if normalized else 1.
                    expected = max((scale * sum(logits[a:b+1, 0] - .4) + .7 * (logits[a, 1] + logits[b, 2]) - 2.,
                                    (a+1, b+1)) for b in range(n) for a in range(b+1))
                    self.assertAlmostEqual(score, expected[0])
                    self.assertEqual(span, expected[1])
                    if offset == -8.:
                        self.assertLess(score, 0)

    def test_tentative_points_and_intervals_use_the_matching_head(self):
        logits = np.full((7, 4), -10.)
        logits[4, 3] = -4.
        logits[1:4, 0], logits[1, 1], logits[3, 2] = 1., -4., -4.
        for form in ([3, 1, 0], [1, 3, 0, 0]):
            self.assertEqual(display_candidate(logits, form, self.settings), [(5, 5)])
        for form in ([0, 0, 3], [0, 0, 3, 1], [0, 0, 1, 3]):
            self.assertEqual(display_candidate(logits, form, self.settings), [(2, 4)])
