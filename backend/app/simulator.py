import asyncio
import dataclasses
import datetime
import logging
import random
from collections.abc import Callable, Mapping
from typing import Optional

from sqlalchemy.orm import Session

from .models import SessionLocal, DeviceData, DeviceState
from .standards import get_ramp_rate, get_standard
from .utils import _now_utc_naive, primary_setpoint, ramp_rate_from_sop, round_reading, total_pause_seconds
from . import device_state
from .schedule_service import (
    ConditionAdvance,
    advance_running_condition,
    execution_belongs_to_schedule,
    running_schedule_info,
)
from .constants import AMBIENT_TEMP, AMBIENT_HUMIDITY, STABILIZATION_MINUTES
from .line import push_message

logger = logging.getLogger("app")

# 兩輪隔太久（電腦睡眠、重啟）時，一輪最多只推進這麼多秒，避免溫度一次跳太多
MAX_TICK_SECONDS = 10.0


@dataclasses.dataclass
class _SimParams:
    high_temp: float
    low_temp: Optional[float]
    dwell_seconds: float
    cycles: int
    max_ramp_rate: float
    elapsed_seconds: float = 1.0


# ── 模擬器輔助函數 ──────────────────────────────────────────────────────────


def _setpoints(standard: Mapping) -> tuple[float, Optional[float]]:
    """測試條件的（高溫, 低溫）；沒有低溫那端就是 None。"""
    high = primary_setpoint(standard)
    return AMBIENT_TEMP if high is None else high, standard.get("low_temperature")


def _starts_with_cooling(low_temp: Optional[float]) -> bool:
    return low_temp is not None and low_temp < AMBIENT_TEMP


def is_two_temp(high_temp: float, low_temp: Optional[float]) -> bool:
    return low_temp is not None and abs(high_temp - low_temp) > 0.1


def phases_of_condition(sop_id: str) -> list[str]:
    """這個測試條件會經過的升降溫與停留相位，照先後順序。

    手動跳相位只能跳到這裡面的：跳到沒有的相位，模擬器會拿不存在的溫度去算而停掉。
    """
    high_temp, low_temp = _setpoints(get_standard(sop_id) or {})
    two_temp = is_two_temp(high_temp, low_temp)
    cooling = _starts_with_cooling(low_temp)
    phases = ["ramp_to_low"] if cooling else []
    # 只有低溫的測試到了低溫就直接停留，不會再升溫
    if two_temp or not cooling:
        phases.append("ramp_to_high")
    phases.append("dwell_high")
    if two_temp:
        phases += ["ramp_to_low2", "dwell_low"]
    phases.append("ramp_to_ambient")
    return phases


def _move_toward(current: float, target: float, max_change: float) -> float:
    diff = target - current
    if abs(diff) <= 0.1:
        return target
    change = min(abs(diff), max_change)
    return current + (change if diff > 0 else -change)


def _update_humidity(
    item: dict, target_humi, new_temp: float, current_humi: float
) -> None:
    """更新 item["humidity"] 模擬值。"""
    if target_humi is not None and new_temp >= 0:
        humi_diff = target_humi - current_humi
        humi_change = min(abs(humi_diff), 0.3)
        tracked = current_humi + (humi_change if humi_diff > 0 else -humi_change)
        item["humidity"] = round(tracked + random.uniform(-0.2, 0.2), 1)
    elif new_temp < 0:
        item["humidity"] = round(
            max(0.0, current_humi - 0.1 + random.uniform(-0.05, 0.05)), 1
        )
    else:
        item["humidity"] = round(
            max(0.0, min(100.0, current_humi + random.uniform(-0.3, 0.3))), 1
        )


def _tick_dwell_half(item: dict, elapsed: float, dwell_seconds: float) -> None:
    """停留時間過半時設定 flag；只在首次過半時寫入，不重複賦值。"""
    if elapsed >= dwell_seconds * 0.5 and not item.get("dwell_half_fired"):
        item["dwell_half_fired"] = True


def _accum_dwell_elapsed(
    dwell_key: str, dwell_start, now, elapsed_seconds: float, dwell_elapsed_times: dict
) -> float:
    """每 tick 累計 elapsed_seconds（已 cap 10s）。live 進 dwell 時 _set_dwell_start 已把
    已 dwell 秒數釘為 0；只有重啟後（dwell_elapsed 尚未建立）才用 wall-clock 播種接回進度。
    測試沒在跑的時間不會混進來：device_state 的 _exclude_idle_time 已經把起點往後移了那段長度。"""
    if dwell_key not in dwell_elapsed_times:
        dwell_elapsed_times[dwell_key] = max(0.0, (now - dwell_start).total_seconds())
    else:
        dwell_elapsed_times[dwell_key] += elapsed_seconds
    return dwell_elapsed_times[dwell_key]


def _advance_sim_phase(
    device_id: str,
    item: dict,
    now,
    dwell_start_times: dict,
    dwell_elapsed_times: dict,
    p: _SimParams,
) -> float:
    ambient = AMBIENT_TEMP
    max_change = p.max_ramp_rate / 60.0 * p.elapsed_seconds
    sim_phase = item.get("sim_phase", "")
    sim_cycle = item.get("sim_cycle", 0)

    # 首次啟動或從 idle 恢復
    if not sim_phase or sim_phase == "idle":
        item["sim_phase"] = "ramp_to_low" if _starts_with_cooling(p.low_temp) else "ramp_to_high"
        item["sim_cycle"] = 0
        sim_phase = item["sim_phase"]
        dwell_start_times.pop(device_id, None)

    current_temp = item.get("temperature", AMBIENT_TEMP)
    new_temp = current_temp

    def _set_dwell_start(key_suffix: str, field: str):
        key = f"{device_id}_{key_suffix}"
        dwell_start_times[key] = now
        item[field] = now.isoformat()
        # live 進 dwell 就把已 dwell 秒數釘為 0，之後只累加 RUNNING tick。
        # 否則首個 dwell tick 會用 wall-clock (now - dwell_start) 播種，暫停剛好卡在
        # 「翻成 dwell」到「第一個 dwell tick」之間時，會把暫停時間當成已 dwell、提早結束。
        # 重啟復原走的是另一條路（dwell_start 從 DB 還原、dwell_elapsed 尚未建立），
        # 仍由 _accum_dwell_elapsed 的 wall-clock 播種正確接手。
        dwell_elapsed_times[key] = 0.0

    def _restore_dwell_start(key_suffix: str, field: str) -> datetime.datetime:
        # 重啟後從 DB 欄位恢復計時起點，避免 dwell 重算
        key = f"{device_id}_{key_suffix}"
        if key not in dwell_start_times:
            stored = item.get(field)
            if stored:
                try:
                    t = datetime.datetime.fromisoformat(stored)
                    if t.tzinfo is not None:
                        t = t.replace(tzinfo=None)
                    dwell_start_times[key] = t
                except Exception:
                    _set_dwell_start(key_suffix, field)
            else:
                _set_dwell_start(key_suffix, field)
        return dwell_start_times[key]

    def _end_dwell(dwell_key: str, field: str):
        # dwell/穩定結束的共同收尾：清掉計時累計與起點欄位（三個 hold 相位共用）
        del dwell_elapsed_times[dwell_key]
        dwell_start_times.pop(dwell_key, None)
        item.pop(field, None)

    if sim_phase == "ramp_to_low":
        new_temp = _move_toward(current_temp, p.low_temp, max_change)
        if abs(new_temp - p.low_temp) <= 0.1:
            new_temp = p.low_temp
            if not is_two_temp(p.high_temp, p.low_temp):
                # 單溫冷測：直接進入 dwell_high
                item["sim_phase"] = "dwell_high"
                _set_dwell_start("high", "dwell_high_start")
            else:
                item["sim_phase"] = "ramp_to_high"

    elif sim_phase == "ramp_to_high":
        new_temp = _move_toward(current_temp, p.high_temp, max_change)
        if abs(new_temp - p.high_temp) <= 0.1:
            new_temp = p.high_temp
            item["sim_phase"] = "dwell_high"
            _set_dwell_start("high", "dwell_high_start")

    elif sim_phase == "dwell_high":
        new_temp = p.high_temp
        dwell_key = f"{device_id}_high"
        dwell_start = _restore_dwell_start("high", "dwell_high_start")
        elapsed = _accum_dwell_elapsed(dwell_key, dwell_start, now, p.elapsed_seconds, dwell_elapsed_times)
        _tick_dwell_half(item, elapsed, p.dwell_seconds)
        if elapsed >= p.dwell_seconds:
            _end_dwell(dwell_key, "dwell_high_start")
            item["dwell_half_fired"] = False
            # 兩溫循環：降至 low_temp；單溫：直接回常溫
            item["sim_phase"] = "ramp_to_low2" if is_two_temp(p.high_temp, p.low_temp) else "ramp_to_ambient"

    elif sim_phase == "ramp_to_low2":
        new_temp = _move_toward(current_temp, p.low_temp, max_change)
        if abs(new_temp - p.low_temp) <= 0.1:
            new_temp = p.low_temp
            item["sim_phase"] = "dwell_low"
            _set_dwell_start("low", "dwell_low_start")

    elif sim_phase == "dwell_low":
        new_temp = p.low_temp
        dwell_key = f"{device_id}_low"
        dwell_start = _restore_dwell_start("low", "dwell_low_start")
        elapsed = _accum_dwell_elapsed(dwell_key, dwell_start, now, p.elapsed_seconds, dwell_elapsed_times)
        _tick_dwell_half(item, elapsed, p.dwell_seconds)
        if elapsed >= p.dwell_seconds:
            _end_dwell(dwell_key, "dwell_low_start")
            item["dwell_half_fired"] = False
            item["sim_cycle"] = sim_cycle + 1
            item["sim_phase"] = "ramp_to_high" if item["sim_cycle"] < p.cycles else "ramp_to_ambient"

    elif sim_phase == "ramp_to_ambient":
        new_temp = _move_toward(current_temp, ambient, max_change)
        if abs(new_temp - ambient) <= 0.1:
            new_temp = ambient
            # 回到常溫不等於結束：常溫穩定 30 分鐘也是測試流程，期間設備仍占用
            item["sim_phase"] = "stabilize"
            _set_dwell_start("stab", "stab_start")

    elif sim_phase == "stabilize":
        new_temp = ambient
        dwell_key = f"{device_id}_stab"
        dwell_start = _restore_dwell_start("stab", "stab_start")
        elapsed = _accum_dwell_elapsed(dwell_key, dwell_start, now, p.elapsed_seconds, dwell_elapsed_times)
        if elapsed >= STABILIZATION_MINUTES * 60.0:
            _end_dwell(dwell_key, "stab_start")
            item["sim_phase"] = "done"

    return new_temp


async def _sim_handle_running(
    device_id: str, item: dict, now, dwell_start_times: dict, dwell_elapsed_times: dict, elapsed_seconds: float
) -> None:
    standard_id = item.get("standard_id")
    standard = get_standard(standard_id) if standard_id else None
    max_ramp_rate = get_ramp_rate(standard_id) if standard_id else 1.0

    high_temp, low_temp = _setpoints(standard or {})
    dwell_seconds = 3600.0
    cycles = 1
    target_humi = None

    if standard:
        dwell_seconds = (standard.get("dwell_time_hours") or 1.0) * 3600.0
        cycles = standard.get("cycles") or 1
        target_humi = standard.get("humidity_rh_percent")

    new_temp = _advance_sim_phase(
        device_id, item, now, dwell_start_times, dwell_elapsed_times,
        _SimParams(
            high_temp=high_temp,
            low_temp=low_temp,
            dwell_seconds=dwell_seconds,
            cycles=cycles,
            max_ramp_rate=max_ramp_rate,
            elapsed_seconds=elapsed_seconds,
        ),
    )

    # 這裡不進位：每秒只變化零點零幾度，逐秒四捨五入會把誤差一路累積成速率偏差，
    # 實際曲線就跟設定值與結束時間的估算分開了。要給人看或存檔時才用 round_reading
    item["temperature"] = new_temp
    _update_humidity(item, target_humi, new_temp, item.get("humidity", AMBIENT_HUMIDITY))


def _sim_handle_finishing(
    item: dict,
    current_temp: float,
    current_humi: float,
    elapsed_seconds: float = 1.0,
) -> bool:
    """推進降溫；到達常溫時回 True，由 data_simulator 透過 state interface 完成清場。"""
    # 與「還要降多久」的估算共用同一份速率，模擬與估算不會分岔
    finishing_ramp = ramp_rate_from_sop(item.get("active_sop_json")) / 60.0 * elapsed_seconds

    diff = AMBIENT_TEMP - current_temp
    if abs(diff) > 0.5:
        # 同 _sim_handle_running：逐秒進位會讓實際降溫時間偏離估算
        item["temperature"] = current_temp + (finishing_ramp if diff > 0 else -finishing_ramp)
        completed = False
    else:
        item["temperature"] = AMBIENT_TEMP
        completed = True

    item["humidity"] = round(
        max(0.0, min(100.0, current_humi + random.uniform(-0.2, 0.2))), 1
    )
    return completed


def _sim_handle_emergency(item: dict, current_temp: float, current_humi: float) -> None:
    """處理 EMERGENCY 狀態：溫濕度微幅震盪。"""
    item["temperature"] = round(current_temp + random.uniform(-0.05, 0.05), 2)
    item["humidity"] = round(
        max(0.0, min(100.0, current_humi + random.uniform(-0.1, 0.1))), 1
    )


def _record_device_data(
    device_id: str,
    item: Mapping[str, object],
    now: datetime.datetime,
) -> None:
    with SessionLocal() as db:
        db.add(DeviceData(
            device_id=device_id,
            temperature=round_reading(item["temperature"]),
            humidity=item.get("humidity", AMBIENT_HUMIDITY),
            timestamp=now,
        ))
        db.commit()


async def _apply_simulated_item_with_retry(
    states: device_state.DeviceStateManager,
    device_id: str,
    item: dict,
    *,
    expected_status: str,
    expected_sim_phase: str | None,
    complete: bool = False,
    checkpoint: bool = False,
    on_complete: Callable[[Session, DeviceState], None] | None = None,
    attempts: int = 2,
) -> device_state.TransitionResult | None:
    for attempt in range(attempts):
        try:
            return await states.advance(
                device_id,
                temperature=item.get("temperature", AMBIENT_TEMP),
                humidity=item.get("humidity", AMBIENT_HUMIDITY),
                sim_phase=item.get("sim_phase"),
                sim_cycle=item.get("sim_cycle", 0),
                dwell_half_fired=item.get("dwell_half_fired", False),
                dwell_high_start=item.get("dwell_high_start"),
                dwell_low_start=item.get("dwell_low_start"),
                stab_start=item.get("stab_start"),
                expected_statuses=(expected_status,),
                expected_sim_phase=expected_sim_phase,
                complete=complete,
                checkpoint=checkpoint,
                on_complete=on_complete,
            )
        except Exception as error:
            if attempt + 1 < attempts:
                logger.warning(f"[{device_id}] state checkpoint retry: {error}")
                await asyncio.sleep(0.5)
            else:
                logger.error(f"[{device_id}] state checkpoint failed: {error}")
    return None


# ── 主模擬迴圈 ───────────────────────────────────────────────────────────────


async def data_simulator(states: device_state.DeviceStateManager) -> None:
    """每秒推進所有設備，並以目前狀態與相位作為 optimistic-write 前提。

    記憶體狀態每個 tick 都會更新；感測資料與 device_state 每 10 個 tick 才落盤。
    測試自然跑完時，執行紀錄與排程進度跟回待機同一筆交易；發送通知只能在狀態轉換成功後
    執行，避免使用者操作與模擬器同時改狀態時重複結案。
    """
    write_counters: dict = {}
    dwell_start_times: dict = {}
    dwell_elapsed_times: dict = {}
    last_tick: dict = {}
    last_paused: dict = {}  # 上一輪時總共暫停了多久，用來分出兩輪之間有多少是暫停

    while True:
        now = _now_utc_naive()

        for device_id in states:
            item = dict(states[device_id])
            status = item.get("status", "OFFLINE")
            expected_sim_phase = item.get("sim_phase")

            # IDLE 設備跳過，不做無謂迭代
            if status == "IDLE":
                if write_counters.get(device_id, 0) != 0:
                    write_counters[device_id] = 0
                last_tick.pop(device_id, None)
                continue

            current_temp = item.get("temperature", AMBIENT_TEMP)
            current_humi = item.get("humidity", AMBIENT_HUMIDITY)

            if device_id not in write_counters:
                write_counters[device_id] = 0

            # 計算真實 elapsed 時間，避免 asyncio.sleep 不精確導致升溫速率偏慢
            prev = last_tick.get(device_id)
            elapsed_seconds = (now - prev).total_seconds() if prev else 1.0
            # 超過上限的部分測試沒有前進，要當成暫停扣掉，不然預計結束時間會太早；
            # 其中人按暫停的那段另外會扣，不能再扣一次
            now_utc = now.replace(tzinfo=datetime.timezone.utc)
            paused_total = total_pause_seconds(item, now_utc)
            paused_since = max(0.0, paused_total - last_paused.get(device_id, paused_total))
            stalled_seconds = elapsed_seconds - MAX_TICK_SECONDS - paused_since
            elapsed_seconds = min(elapsed_seconds, MAX_TICK_SECONDS)
            last_tick[device_id] = now
            if status in ("RUNNING", "PAUSED") and stalled_seconds > 0:
                stalled = await states.advance(
                    device_id, idle_seconds=stalled_seconds, expected_statuses=(status,),
                )
                item = dict(stalled.after)
            last_paused[device_id] = total_pause_seconds(item, now_utc)

            if status == "RUNNING":
                await _sim_handle_running(device_id, item, now, dwell_start_times, dwell_elapsed_times, elapsed_seconds)
                # 測試自然完成（ramp_to_ambient 降溫到 25°C）
                if item.get("sim_phase") == "done":
                    execution_id = item.get("active_execution_id")
                    progress: ConditionAdvance | None = None

                    def advance_schedule(db: Session, _state: DeviceState) -> None:
                        nonlocal progress
                        progress = advance_running_condition(db, execution_id)

                    completion = await _apply_simulated_item_with_retry(
                        states,
                        device_id,
                        item,
                        expected_status="RUNNING",
                        expected_sim_phase=expected_sim_phase,
                        complete=True,
                        on_complete=advance_schedule,
                        attempts=3,
                    )
                    if completion is None or not completion.changed:
                        continue
                    logger.info(f"[{device_id}] 測試自然完成，回待機。")
                    try:
                        push_text = None
                        if progress is not None:
                            # 屬於排程的這裡只講條件完成，「測試完成」等人員在排程頁面確認後才推
                            push_text = (
                                f"✅ 條件 {progress.new_index}/{progress.total} 完成\n"
                                f"專案：{progress.project_number} / {progress.sample_name}\n"
                                f"設備：{device_id}\n請至排程頁面確認下一步"
                            )
                            logger.info(
                                f"[{device_id}] 排程 {progress.schedule_id} "
                                f"條件 {progress.new_index}/{progress.total} 完成，等待人員確認"
                            )
                        elif not await asyncio.to_thread(execution_belongs_to_schedule, execution_id):
                            push_text = (
                                f"✅ 測試完成\n設備：{device_id}\n"
                                f"測試：{completion.before.get('running_sop_name')}"
                            )
                        if push_text and not completion.before.get("manual_mode"):
                            asyncio.create_task(push_message(push_text))
                    except Exception as e:
                        logger.error(f"[{device_id}] 測試完成通知失敗：{e}", exc_info=True)
                    continue
            elif status == "FINISHING":
                completed = _sim_handle_finishing(item, current_temp, current_humi, elapsed_seconds)
                if completed:
                    completion = await _apply_simulated_item_with_retry(
                        states,
                        device_id,
                        item,
                        expected_status="FINISHING",
                        expected_sim_phase=expected_sim_phase,
                        complete=True,
                    )
                    if completion is None or not completion.changed:
                        continue
                    for _suffix in ("_high", "_low", "_stab"):
                        _k = f"{device_id}{_suffix}"
                        dwell_start_times.pop(_k, None)
                        dwell_elapsed_times.pop(_k, None)
                    logger.info(f"[{device_id}] 手動停止降溫完成，回待機。")
                    if not completion.before.get("skip_push", False):
                        # 中止不是完成：排程與治具都不動，只查名字給通知用
                        push_text = f"⏹ 測試已中止\n設備：{device_id}\n已降回常溫、回到待機"
                        stopped_execution_id = completion.before.get("active_execution_id")
                        try:
                            pending = await asyncio.to_thread(running_schedule_info, stopped_execution_id)
                            if pending is not None:
                                logger.info(
                                    f"[{device_id}] 排程 {pending.schedule_id} 維持進行中，待人員結案"
                                )
                                push_text += (
                                    f"\n專案：{pending.project_number} / {pending.sample_name}"
                                    "\n排程仍為進行中，請至排程頁面接續條件或取消排程"
                                )
                        except Exception as e:
                            logger.error(f"[{device_id}] 查進行中排程失敗：{e}", exc_info=True)
                        asyncio.create_task(push_message(push_text))
                    continue
            elif status == "EMERGENCY":
                _sim_handle_emergency(item, current_temp, current_humi)

            if status in ["RUNNING", "FINISHING", "EMERGENCY"]:
                write_counters[device_id] += 1
                checkpoint = write_counters[device_id] >= 10
                result = await _apply_simulated_item_with_retry(
                    states,
                    device_id,
                    item,
                    expected_status=status,
                    expected_sim_phase=expected_sim_phase,
                    checkpoint=checkpoint,
                    attempts=2 if checkpoint else 1,
                )
                if (
                    checkpoint
                    and result is not None
                    and result.reason in ("advanced", "no_changes")
                ):
                    for _attempt in range(2):
                        try:
                            await asyncio.to_thread(
                                _record_device_data,
                                device_id,
                                result.after,
                                now,
                            )
                            break
                        except Exception as e:
                            if _attempt == 0:
                                logger.warning(f"[{device_id}] DB write retry: {e}")
                                await asyncio.sleep(0.5)
                            else:
                                logger.error(f"[{device_id}] DB write error after retry: {e}")
                if checkpoint:
                    write_counters[device_id] = 0
            else:
                write_counters[device_id] = 0

        await asyncio.sleep(1)
