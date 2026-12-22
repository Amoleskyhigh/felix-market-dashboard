"""Fail-closed contract tests for the canonical Shiller PE payload."""

import json
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def validate_shiller(value):
    required = ("status", "source", "asOf", "freshness", "sourceStatus")
    if not isinstance(value, dict) or any(k not in value for k in required):
        return False
    status = value["status"]
    freshness = value.get("freshness") or {}
    if status not in ("available", "stale", "unavailable"):
        return False
    if status == "unavailable":
        return (value.get("current") is None and value.get("asOf") is None
                and value.get("source") is None
                and value.get("sourceStatus") == "failed"
                and value.get("dailyHistory") == []
                and freshness.get("isFresh") is False)
    if not value.get("source") or not value.get("asOf"):
        return False
    try:
        as_of = date.fromisoformat(value["asOf"])
    except (TypeError, ValueError):
        return False
    if as_of > date.today() or freshness.get("asOf") != value["asOf"]:
        return False
    if value.get("sourceStatus") not in ("ok", "stale", "snapshot-cache"):
        return False
    return freshness.get("isFresh") is (status == "available")


def test_snapshot_contract():
    for relative in ("docs/market-data-snapshot.json", "market-data-snapshot.json"):
        snapshot = json.loads((ROOT / relative).read_text(encoding="utf-8"))
        shiller = snapshot.get("shiller")
        assert validate_shiller(shiller), (relative, shiller)
        assert isinstance(shiller.get("current"), (int, float))
        assert shiller.get("history")


def test_unavailable_clears_old_data():
    unavailable = {
        "current": None, "history": [], "status": "unavailable",
        "source": None, "asOf": None, "sourceStatus": "failed",
        "dailyHistory": [],
        "freshness": {"asOf": None, "isFresh": False},
    }
    assert validate_shiller(unavailable)


def test_missing_metadata_is_rejected():
    valid = {
        "current": 40.0, "history": [{"date": "2026-11-01", "value": 40.0}],
        "status": "available", "source": "test", "asOf": "2026-11-01",
        "sourceStatus": "ok", "freshness": {"asOf": "2026-11-01", "isFresh": True},
    }
    for key in ("status", "source", "asOf", "freshness", "sourceStatus"):
        broken = dict(valid)
        broken.pop(key)
        assert not validate_shiller(broken), key


def test_future_observation_is_rejected():
    future = {
        "current": 40.0, "history": [{"date": "2099-01-01", "value": 40.0}],
        "status": "available", "source": "test", "asOf": "2099-01-01",
        "sourceStatus": "ok",
        "freshness": {"asOf": "2099-01-01", "isFresh": True},
    }
    assert not validate_shiller(future)


def test_unavailable_requires_failed_source_status():
    invalid = {
        "current": None, "history": [], "status": "unavailable",
        "source": None, "asOf": None, "sourceStatus": "ok",
        "freshness": {"asOf": None, "isFresh": False},
    }
    assert not validate_shiller(invalid)


if __name__ == "__main__":
    test_snapshot_contract()
    test_unavailable_clears_old_data()
    test_future_observation_is_rejected()
    test_unavailable_requires_failed_source_status()
    print("PASS Shiller metadata contract")
