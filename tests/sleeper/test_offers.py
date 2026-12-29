import copy
import importlib
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from fixtures import AS_OF, CMC, PICKS, PLAYERS, BRAVO_OFFER, ROSTERS, USER_ID, USERS, ALPHA_OFFER


class OfferTests(unittest.TestCase):
    def setUp(self):
        # Missing production behavior is an assertion failure, not an import crash.
        try:
            self.module = importlib.import_module("sleeper_local.offers")
        except ModuleNotFoundError:
            self.fail("Offer normalization has not been implemented")

    def report(self, trades, players=None, picks=None):
        return self.module.normalize_offers(
            trades, PLAYERS if players is None else players, ROSTERS, USERS,
            PICKS if picks is None else picks, 3, AS_OF,
        )

    def test_cmc_offer_sends_both_firsts_away(self):
        offer = self.report([CMC])["offers"][0]
        self.assertEqual(offer["direction"], "incoming")
        self.assertEqual(offer["receives"][0]["playerId"], "4034")
        self.assertEqual(offer["sends"][0]["playerId"], "13279")
        firsts = [asset for asset in offer["sends"] if asset["kind"] == "draft_pick"]
        self.assertEqual([asset["originalRosterId"] for asset in firsts], [4, 6])
        self.assertEqual([asset["senderRosterId"] for asset in firsts], [3, 3])
        self.assertEqual([asset["recipientRosterId"] for asset in firsts], [11, 11])

    def test_alpha_gives_echo_pick_to_user(self):
        offer = self.report([ALPHA_OFFER])["offers"][0]
        self.assertEqual([asset["playerId"] for asset in offer["sends"]], ["11584"])
        received = offer["receives"]
        self.assertEqual([asset["playerId"] for asset in received if asset["kind"] == "player"],
                         ["12533", "13293", "6803"])
        self.assertEqual(received[-1]["originalRosterId"], 11)
        self.assertEqual(received[-1]["senderRosterId"], 2)
        self.assertEqual(received[-1]["recipientRosterId"], 3)
        self.assertIn("Manager E", received[-1]["label"])

    def test_bravo_offer_is_outgoing_and_second_is_foxtrot_origin(self):
        offer = self.report([BRAVO_OFFER])["offers"][0]
        self.assertEqual(offer["direction"], "outgoing")
        self.assertEqual(offer["partner"], "Manager B")
        self.assertEqual(offer["receives"][0]["playerId"], "12512")
        self.assertEqual(offer["sends"][-1]["originalRosterId"], 12)
        self.assertEqual(offer["sends"][-1]["round"], 2)

    def test_empty_inbox_is_successful_report(self):
        report = self.report([])
        self.assertEqual(report["offers"], [])
        self.assertEqual(report["retrievedAt"], AS_OF)

    def test_preserves_proposal_time_instead_of_retrieval_time(self):
        offer = self.report([CMC])["offers"][0]
        self.assertEqual(offer["observedAt"], "2026-09-16T21:04:14.202000Z")
        self.assertEqual(offer["retrievedAt"], AS_OF)

    def test_dynamic_roster_identity(self):
        self.assertEqual(self.module.resolve_roster(ROSTERS, USER_ID), 3)
        modified = copy.deepcopy(ROSTERS)
        modified[2]["roster_id"] = 8
        self.assertEqual(self.module.resolve_roster(modified, USER_ID), 8)
        with self.assertRaises(self.module.ReaderError):
            self.module.resolve_roster(ROSTERS, "not-in-league")

    def test_missing_roster_fields_are_not_a_default_identity(self):
        with self.assertRaises(self.module.ReaderError):
            self.module.resolve_roster([{"owner_id": USER_ID}], USER_ID)

    def test_bad_trade_fields_fail_instead_of_empty_or_partial_inbox(self):
        changes = [
            {"status": "complete"}, {"created": "not-a-time"}, {"created": 10**30},
            {"consenter_ids": None}, {"roster_ids": [1, 2]},
            {"draft_picks": ["4,2027,1,3"]}, {"draft_picks": ["4,2027,1,3,3"]},
            {"adds": {"4034": 3}}, {"drops": None},
            {"adds": {"13279": 11, "4034": 999}},
        ]
        for change in changes:
            with self.subTest(change=change):
                trade = copy.deepcopy(CMC)
                trade.update(change)
                with self.assertRaises(self.module.ReaderError):
                    self.report([trade])

    def test_malformed_player_ids_still_fail(self):
        for bad in ("det", "D", "DETR", "DE1", "", "D\u00c9T", "\u0661\u0662"):
            with self.subTest(bad=bad), self.assertRaises(self.module.ReaderError):
                self.report([dict(copy.deepcopy(CMC), adds={bad: 3}, drops={bad: 11})])

    def test_duplicate_proposal_ids_fail(self):
        with self.assertRaises(self.module.ReaderError):
            self.report([CMC, CMC])

    def test_missing_asset_fields_are_not_interpreted_as_no_assets(self):
        trade = copy.deepcopy(CMC)
        del trade["adds"]
        del trade["drops"]
        with self.assertRaises(self.module.ReaderError):
            self.report([trade])
        trade = copy.deepcopy(CMC)
        del trade["draft_picks"]
        with self.assertRaises(self.module.ReaderError):
            self.report([trade])

    def test_name_fallback_applies_after_control_filtering_and_clipping(self):
        for value, expected in [
            ("\x00\u200b", "Unknown"), (" \t ", "Unknown"), (" " * 150 + "X", "Unknown"),
            ("A\x00B\u200b", "AB"), ("🏈" * 151, "🏈" * 150),
        ]:
            with self.subTest(value=value):
                name = self.module.safe_name(value, "Unknown")
                self.assertEqual(name, expected)
                self.assertEqual(self.module.safe_name(name, "Unknown"), name)

    def test_long_generated_player_fallback_is_stable_on_the_first_pass(self):
        fallback = "Unknown player " + "1" * 200
        name = self.module.safe_name(None, fallback)
        self.assertEqual(name, fallback[:150])
        self.assertEqual(self.module.safe_name(name, fallback), name)

    def test_unknown_players_are_visible_not_dropped(self):
        offer = self.report([CMC], players={})["offers"][0]
        self.assertIn("4034", offer["receives"][0]["label"])
        self.assertTrue(offer["warnings"])

    def test_cached_pick_ownership_mismatch_warns_without_reversal(self):
        wrong = copy.deepcopy(PICKS)
        wrong[1]["owner_id"] = 11
        offer = self.report([CMC], picks=wrong)["offers"][0]
        self.assertTrue(any("ownership" in warning.lower() for warning in offer["warnings"]))
        self.assertEqual(offer["sends"][-2]["originalRosterId"], 4)

    def test_unconsented_creator_is_still_incoming(self):
        trade = copy.deepcopy(CMC)
        trade["consenter_ids"] = []
        self.assertEqual(self.report([trade])["offers"][0]["direction"], "incoming")

    def test_all_consented_pending_trade_is_distinguished(self):
        trade = copy.deepcopy(CMC)
        trade["consenter_ids"] = [3, 11]
        self.assertEqual(self.report([trade])["offers"][0]["direction"], "awaiting_execution")

    def test_unrelated_user_metadata_is_not_preserved(self):
        trade = copy.deepcopy(CMC)
        trade["metadata"] = {"private": "do-not-save"}
        self.assertNotIn("do-not-save", str(self.report([trade])))

    def test_faab_component_is_not_silently_omitted(self):
        trade = copy.deepcopy(CMC)
        trade["waiver_budget"] = ["3-11-10"]
        offer = self.report([trade])["offers"][0]
        self.assertTrue(any("FAAB" in warning for warning in offer["warnings"]))
        self.assertEqual(offer["unresolvedFaab"], ["3-11-10"])

    def test_missing_or_malformed_faab_is_not_interpreted_as_absent(self):
        for invalid in [False, 0, "", {}, "3-11-10"]:
            with self.subTest(kind=type(invalid).__name__):
                trade = copy.deepcopy(CMC)
                trade["waiver_budget"] = invalid
                with self.assertRaises(self.module.ReaderError):
                    self.report([trade])
        trade = copy.deepcopy(CMC)
        del trade["waiver_budget"]
        with self.assertRaises(self.module.ReaderError):
            self.report([trade])


if __name__ == "__main__":
    unittest.main()
