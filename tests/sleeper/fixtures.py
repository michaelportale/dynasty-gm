# SYNTHETIC fixtures: league, user, roster and transaction IDs and manager handles are fake.
# Player names and IDs are public NFL/Sleeper data, not league members.
"""Synthetic, non-identifying fixtures. Handles and names are made up."""
import os as _os
from pathlib import Path as _Path
_os.environ["DYNASTY_GM_CONFIG"] = str(_Path(__file__).with_name("league.test.json"))

AS_OF = "2026-09-16T19:00:00Z"
USER_ID = "700000000000000003"
ROSTERS = [{"roster_id": number, "owner_id": owner} for number, owner in [
    (1, "bravo"), (2, "alpha"), (3, USER_ID), (4, "charlie"),
    (6, "delta"), (11, "echo"), (12, "foxtrot"),
]]
USERS = [{"user_id": owner, "display_name": name} for owner, name in [
    ("bravo", "manager_b"), ("alpha", "manager_a"), (USER_ID, "manager_l"),
    ("charlie", "manager_c"), ("delta", "manager_d"), ("echo", "manager_e"),
    ("foxtrot", "manager_f"),
]]
PLAYERS = {identifier: {"full_name": name, "position": position} for identifier, name, position in [
    ("11584", "Bucky Irving", "RB"), ("12533", "Jacory Croskey-Merritt", "RB"),
    ("13293", "Ja'Kobi Lane", "WR"), ("6803", "Brandon Aiyuk", "WR"),
    ("13279", "Carnell Tate", "WR"), ("4034", "Christian McCaffrey", "RB"),
    ("11624", "Xavier Worthy", "WR"), ("12512", "Quinshon Judkins", "RB"),
]}
PICKS = [
    {"roster_id": 11, "season": "2027", "round": 1, "owner_id": 2},
    {"roster_id": 4, "season": "2027", "round": 1, "owner_id": 3},
    {"roster_id": 6, "season": "2028", "round": 1, "owner_id": 3},
    {"roster_id": 12, "season": "2028", "round": 2, "owner_id": 3},
]
ALPHA_OFFER = {
    "transaction_id": "9000000000000000001", "status": "proposed", "creator": "alpha",
    "roster_ids": [2, 3], "consenter_ids": [2], "created": 1789595946335,
    "adds": {"11584": 2, "12533": 3, "13293": 3, "6803": 3},
    "drops": {"11584": 3, "12533": 2, "13293": 2, "6803": 2},
    "draft_picks": ["11,2027,1,3,2"], "waiver_budget": None,
}
CMC = {
    "transaction_id": "9000000000000000002", "status": "proposed", "creator": "echo",
    "roster_ids": [3, 11], "consenter_ids": [11], "created": 1789592654202,
    "adds": {"13279": 11, "4034": 3}, "drops": {"13279": 3, "4034": 11},
    "draft_picks": ["4,2027,1,11,3", "6,2028,1,11,3"], "waiver_budget": None,
}
BRAVO_OFFER = {
    "transaction_id": "9000000000000000003", "status": "proposed", "creator": USER_ID,
    "roster_ids": [1, 3], "consenter_ids": [3], "created": 1789585138127,
    "adds": {"11624": 1, "12512": 3}, "drops": {"11624": 3, "12512": 1},
    "draft_picks": ["12,2028,2,1,3"], "waiver_budget": None,
}
