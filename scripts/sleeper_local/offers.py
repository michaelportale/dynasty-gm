"""Normalize untrusted pending proposals without guessing asset directions."""

from datetime import datetime, timezone
import unicodedata

from .config import ACCOUNT, LEAGUE_ID, MANAGER_NAMES, USER_ID  # noqa: F401  (re-exported)


class ReaderError(Exception):
    """Safe, application-authored messages only; never include upstream errors."""


def safe_name(value, fallback):
    for candidate in (value, fallback):
        if isinstance(candidate, str):
            cleaned = "".join(c for c in candidate if not unicodedata.category(c).startswith("C"))[:150]
            if cleaned.strip():
                return cleaned
    return "Unknown"


def positive_int(value):
    if type(value) is not int or value <= 0:
        raise ReaderError("Sleeper returned an invalid numeric identifier or asset field.")
    return value


def valid_transaction_id(value, *, allow_legacy=False):
    """New IDs must also pass the evaluator's snapshot and CLI checks."""
    return (isinstance(value, str) and value.isdigit()
            and (allow_legacy or (value.isascii() and len(value) <= 24)))


def valid_player_id(value):
    """Sleeper numbers its players and names a team defense by abbreviation, such as DET."""
    return (isinstance(value, str) and value.isascii()
            and (value.isdigit() or (2 <= len(value) <= 3 and value.isalpha() and value.isupper())))


def player_name(player):
    """A team defense can have only a city and a nickname."""
    if player.get("full_name"):
        return player["full_name"]
    parts = [player.get(key) for key in ("first_name", "last_name")]
    return " ".join(parts) if all(isinstance(part, str) and part for part in parts) else None


def resolve_roster(rosters, user_id):
    if not isinstance(rosters, list):
        raise ReaderError("Sleeper returned invalid roster data.")
    matches, seen = [], set()
    for roster in rosters:
        if not isinstance(roster, dict):
            raise ReaderError("Sleeper returned invalid roster data.")
        identifier = positive_int(roster.get("roster_id"))
        if identifier in seen:
            raise ReaderError("Sleeper returned duplicate roster identifiers.")
        seen.add(identifier)
        if roster.get("owner_id") == user_id:
            matches.append(identifier)
    if len(matches) != 1:
        raise ReaderError("Your account must own exactly one roster in this league.")
    return matches[0]


def normalize_offers(trades, players, rosters, users, traded_picks, my_roster_id, retrieved_at):
    if (not isinstance(trades, list) or not isinstance(players, dict)
            or not isinstance(users, list) or not isinstance(traded_picks, list)):
        raise ReaderError("Sleeper returned an unexpected offer-decoding response.")
    positive_int(my_roster_id)
    names = {}
    for user in users:
        if not isinstance(user, dict) or not isinstance(user.get("user_id"), str):
            raise ReaderError("Sleeper returned invalid manager data.")
        username = safe_name(user.get("display_name"), "Unknown manager")
        alias = MANAGER_NAMES.get(username.lower())
        names[user["user_id"]] = username if alias is None else safe_name(alias, "Unknown manager")
    roster_names = {}
    if not isinstance(rosters, list):
        raise ReaderError("Sleeper returned invalid roster data.")
    for roster in rosters:
        if not isinstance(roster, dict):
            raise ReaderError("Sleeper returned invalid roster data.")
        identifier = positive_int(roster.get("roster_id"))
        roster_names[identifier] = names.get(roster.get("owner_id"), f"Roster {identifier}")
    owners = {}
    for pick in traded_picks:
        try:
            key = (positive_int(pick["roster_id"]), int(pick["season"]), positive_int(pick["round"]))
            owners[key] = positive_int(pick["owner_id"])
        except (KeyError, TypeError, ValueError):
            raise ReaderError("Sleeper returned invalid current pick ownership.") from None

    offers, seen = [], set()
    for trade in trades:
        if not isinstance(trade, dict) or trade.get("status") != "proposed":
            raise ReaderError("Sleeper returned a non-proposed or invalid trade row.")
        if any(field not in trade for field in ("adds", "drops", "draft_picks", "waiver_budget")):
            raise ReaderError("Sleeper omitted asset fields; the offer list was not interpreted as complete.")
        identifier = trade.get("transaction_id")
        if not valid_transaction_id(identifier):
            raise ReaderError("Expected a proposal ID string of 1 to 24 ASCII digits.")
        if identifier in seen:
            raise ReaderError("Sleeper returned duplicate proposal identifiers.")
        seen.add(identifier)
        participants, consenters = trade.get("roster_ids"), trade.get("consenter_ids")
        if (not isinstance(participants, list) or len(participants) < 2
                or any(type(r) is not int or r <= 0 for r in participants)
                or len(set(participants)) != len(participants) or my_roster_id not in participants
                or not isinstance(consenters, list)
                or any(type(r) is not int or r not in participants for r in consenters)):
            raise ReaderError("Sleeper returned invalid proposal participants or consent.")
        created = trade.get("created")
        if type(created) is not int or created <= 0:
            raise ReaderError("Sleeper returned an invalid proposal timestamp.")
        try:
            observed = datetime.fromtimestamp(created / 1000, timezone.utc).isoformat().replace("+00:00", "Z")
        except (OverflowError, ValueError, OSError):
            raise ReaderError("Sleeper returned an invalid proposal timestamp.") from None

        adds, drops = trade.get("adds"), trade.get("drops")
        if adds is None:
            adds = {}
        if drops is None:
            drops = {}
        if not isinstance(adds, dict) or not isinstance(drops, dict) or set(adds) != set(drops):
            raise ReaderError("Sleeper returned incomplete player movements.")
        sends, receives, warnings = [], [], []

        def place(asset, sender, recipient):
            if (type(sender) is not int or type(recipient) is not int
                    or sender not in participants or recipient not in participants or sender == recipient):
                raise ReaderError("Sleeper returned invalid asset movement participants.")
            asset.update(senderRosterId=sender, recipientRosterId=recipient)
            if sender == my_roster_id:
                sends.append(asset)
            elif recipient == my_roster_id:
                receives.append(asset)

        for player_id, recipient in adds.items():
            if not valid_player_id(player_id):
                raise ReaderError("Sleeper returned an invalid trade player identifier.")
            player = players.get(player_id)
            if not isinstance(player, dict):
                player = {}
            known = player_name(player)
            name = safe_name(known, f"Unknown player {player_id}")
            if not known:
                warnings.append(f"Player {player_id} could not be resolved.")
            place({"kind": "player", "playerId": player_id, "label": name}, drops[player_id], recipient)

        picks = trade.get("draft_picks", [])
        if picks is None:
            picks = []
        if not isinstance(picks, list):
            raise ReaderError("Sleeper returned invalid proposed draft picks.")
        pick_keys = set()
        for encoded in picks:
            try:
                fields = encoded.split(",")
                if len(fields) != 5 or any(not field.isdigit() for field in fields):
                    raise ValueError
                original, season, round_number, recipient, sender = map(int, fields)
                if original <= 0 or not 2000 <= season <= 2200 or not 1 <= round_number <= 50:
                    raise ValueError
            except (AttributeError, ValueError):
                raise ReaderError("Sleeper returned an invalid proposed pick encoding.") from None
            key = (original, season, round_number)
            if key in pick_keys:
                raise ReaderError("Sleeper returned a duplicate proposed pick.")
            pick_keys.add(key)
            origin_name = roster_names.get(original, f"Unknown original roster {original}")
            if original not in roster_names:
                warnings.append(f"Original pick roster {original} could not be resolved.")
            label = f"{origin_name}'s {season} round {round_number}"
            if owners.get(key, original) != sender:
                warnings.append(f"Cached public pick ownership differs for {label}; verify in Sleeper.")
            place({"kind": "draft_pick", "originalRosterId": original, "season": season,
                   "round": round_number, "label": label}, sender, recipient)

        faab = trade["waiver_budget"]
        if faab is None:
            faab = []
        if not isinstance(faab, list) or any(not isinstance(value, str) or len(value) > 100
                                             or any(c not in "0123456789,-" for c in value) for value in faab):
            raise ReaderError("Sleeper returned an unexpected FAAB component.")
        if faab:
            warnings.append("This offer also moves FAAB; verify the unresolved budget component in Sleeper.")
        all_consented = all(r in consenters for r in participants)
        direction = ("awaiting_execution" if all_consented else
                     "outgoing" if my_roster_id in consenters else "incoming")
        offers.append({
            "transactionId": identifier, "status": "proposed", "direction": direction,
            "participantRosterIds": participants, "consenterRosterIds": consenters,
            "partner": ", ".join(roster_names.get(r, f"Roster {r}") for r in participants if r != my_roster_id),
            "sends": sends, "receives": receives, "unresolvedFaab": faab,
            "observedAt": observed, "retrievedAt": retrieved_at, "warnings": warnings,
        })
    return {"schemaVersion": 1, "leagueId": LEAGUE_ID, "userId": USER_ID,
            "myRosterId": my_roster_id, "retrievedAt": retrieved_at, "offers": offers,
            "warnings": ["Public player/owner data may be cached by Sleeper; this is a timestamped observation."]}
