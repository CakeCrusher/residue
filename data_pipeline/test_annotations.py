"""Regression cases for annotations whose coordinates are easy to misinterpret."""

import unittest

from questions import swiss_questions
from references import Entry, feature_from_parts


def ft(kind, note, location):
    return {"type": kind, "note": note, "location": location, "ligand": "", "id": None, "evidence": []}


def targets(sequence, features):
    record = Entry("fixture", (), 3702, "Arabidopsis thaliana", "Unit test", "fixture",
                   sequence, 1, 1, True, features, "")
    return {a.feature: a for a in swiss_questions(record)}


class NativeLocationTests(unittest.TestCase):
    def test_numbered_repeats_qualifiers_and_adjacent_instances(self):
        rows = targets("ACDEFGHIKLMNPQRSTVWY", [
            ft("Repeat", "Unit 1", (2,4)), ft("Repeat", "Unit 2; atypical", (7,9)),
            ft("Domain", "Unit 4", (10,12)), ft("Motif", "Loop", (13,15)), ft("Motif", "Loop", (16,18))])
        self.assertEqual(rows["Repeat · Unit"].spans, ((2,4),(7,9)))
        self.assertEqual(rows["Domain · Unit 4"].spans, ((10,12),))
        self.assertEqual(rows["Motif · Loop"].spans, ((13,15),(16,18)))

    def test_chemically_identical_modifications_with_different_evidence_notes(self):
        rows = targets("ASGTS", [ft("Modified residue", "Phosphoserine", (2,2)),
                                  ft("Modified residue", "Phosphoserine; by kinase", (5,5))])
        phosphosites = rows["Modified residue · Phosphoserine"]
        self.assertEqual(phosphosites.spans, ((2,2),(5,5)))
        self.assertEqual(phosphosites.provenance["native_features"][1]["note"], "Phosphoserine; by kinase")

    def test_fuzzy_and_isoform_locations_exclude_an_incomplete_answer(self):
        for location in ("<3..6", "P00002-2:3..6", "?", "3..>6"):
            with self.subTest(location=location):
                uncertain = feature_from_parts("DOMAIN", location, ['/note="Unit 2"'])
                rows = targets("ACDEFGHIK", [ft("Domain", "Unit 1", (1,2)), uncertain])
                self.assertNotIn("Domain · Unit", rows)

    def test_disulfide_endpoints_and_qualified_cross_chain_links(self):
        bond = ft("Disulfide bond", "", (2,8))
        rows = targets("ACDEFGHCIK", [bond])
        self.assertEqual(rows["Disulfide bond"].spans, ((2,2),(8,8)))
        rows = targets("ACDEFGHCIK", [bond, ft("Disulfide bond", "Interchain", (2,2))])
        self.assertNotIn("Disulfide bond", rows)

    def test_dual_catalytic_role_remains_part_of_donor_answer(self):
        rows = targets("ADGEAH", [ft("Active site", "Proton donor", (2,2)),
                                   ft("Active site", "Proton donor/acceptor", (6,6))])
        self.assertEqual(rows["Active site · Proton donor"].spans, ((2,2),(6,6)))
        self.assertEqual(rows["Active site · Proton donor/acceptor"].spans, ((6,6),))


if __name__ == "__main__":
    unittest.main()
