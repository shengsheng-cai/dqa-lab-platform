"""自動步驟：模擬器走到哪，SOP 的哪幾步就算做到了（純邏輯，不碰資料庫）。

只看「這一刻剛發生什麼」，不從目前相位回推以前做過什麼。所以人取消勾選之後不會每秒又被
勾回來；提前結束測試時，被跳過的停留與循環也不會算成做過。
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from typing import Any

from .constants import AMBIENT_TEMP, DEFAULT_TEMP_TOLERANCE
from .utils import primary_setpoint

_RAMPS = ("ramp_to_low", "ramp_to_high", "ramp_to_low2")
_DWELL_TRIGGERS = {"dwell_high": "first_dwell", "dwell_low": "second_dwell"}


def _load_sop(item: Mapping[str, Any]) -> dict:
    try:
        sop = json.loads(item.get("active_sop_json") or "{}")
    except ValueError:
        return {}
    return sop if isinstance(sop, dict) else {}


def step_ids(item: Mapping[str, Any]) -> list[int]:
    """這台正在跑的測試有哪些步驟，照 SOP 的順序。"""
    return [step["step_id"] for step in _load_sop(item).get("steps") or []]


def _at_dwell_target(item: Mapping[str, Any], phase: str, sop: Mapping[str, Any]) -> bool:
    """在這個停留相位，而且溫度已經到了。手動跳相位時，相位會比溫度先到。"""
    if item.get("sim_phase") != phase:
        return False
    # 只有低溫的測試，唯一那段停留也叫 dwell_high，所以高溫那端要用主設定點
    target = sop.get("low_temperature") if phase == "dwell_low" else primary_setpoint(sop)
    if target is None:
        return True
    tolerance = sop.get("temp_tolerance", DEFAULT_TEMP_TOLERANCE)
    return abs(item.get("temperature", AMBIENT_TEMP) - target) <= tolerance


def newly_done_steps(
    before: Mapping[str, Any], after: Mapping[str, Any], *, jumped: bool = False,
) -> set[int]:
    """設備從 before 走到 after，這一下做到了哪些自動步驟。

    jumped=True 代表相位是人跳過去的：停留沒有真的做完、測試也不是自然跑完，
    這兩種步驟不算。
    """
    was, now = before.get("sim_phase") or "idle", after.get("sim_phase") or "idle"
    moved = was != now
    # 沒換相位、溫度也沒變（停留時每秒都是這樣），不可能剛做到什麼，省掉解析 SOP
    if (
        not moved
        and before.get("temperature") == after.get("temperature")
        and before.get("dwell_half_fired") == after.get("dwell_half_fired")
    ):
        return set()

    sop = _load_sop(after)
    reached = set()
    if (now in _RAMPS and not was.startswith("ramp")) or (
        was == "idle" and now in _DWELL_TRIGGERS
    ):
        reached.add("first_ramp")
    for phase, trigger in _DWELL_TRIGGERS.items():
        if _at_dwell_target(after, phase, sop) and not _at_dwell_target(before, phase, sop):
            reached.add(trigger)
    if after.get("dwell_half_fired") and not before.get("dwell_half_fired"):
        reached.add("dwell_half")
    cycle = after.get("sim_cycle") or 0
    if cycle != (before.get("sim_cycle") or 0) and cycle * 2 >= (sop.get("cycles") or 1):
        reached.add("cycle_half")
    if moved and not jumped:
        # 後端停機很久才重啟時，停留可能一口氣走完，看不到「剛過半」那一刻
        if was in _DWELL_TRIGGERS:
            reached.add("dwell_half")
        if now == "ramp_to_ambient":
            reached.add("complete")

    return {
        step["step_id"]
        for step in sop.get("steps") or []
        if step.get("auto_trigger") in reached
    }
