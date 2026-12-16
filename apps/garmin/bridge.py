"""open-coach Garmin bridge.

A small internal HTTP service around the unofficial `garminconnect` library (which uses
curl_cffi to get past Garmin's Cloudflare-protected login). It is stateless: the API keeps
the tokens, encrypted, and sends them with every request; the bridge returns them again,
refreshed if Garmin issued new ones. It never stores passwords or tokens.

Only reachable inside the Docker network (or on localhost), and every request must carry
the shared secret in X-Bridge-Secret.
"""

from __future__ import annotations

import hmac
import json
import re
import logging
import os
from datetime import date, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from garminconnect import exercises as gx
from garminconnect import workout as gw
from garminconnect import (
    Garmin,
    GarminConnectAuthenticationError,
    GarminConnectConnectionError,
    GarminConnectTooManyRequestsError,
)

SECRET = os.environ.get("GARMIN_BRIDGE_SECRET", "")
log = logging.getLogger("garmin-bridge")


class BridgeError(Exception):
    def __init__(self, status: int, code: str, detail: str = ""):
        super().__init__(code)
        self.status, self.code, self.detail = status, code, detail


def _get(d: Any, *path: Any, default: Any = None) -> Any:
    for p in path:
        try:
            d = d[p]
        except (KeyError, IndexError, TypeError):
            return default
    return d if d is not None else default


def _r(x: Any, n: int = 1) -> float | None:
    return round(float(x), n) if isinstance(x, (int, float)) else None


def _phrase(code: Any) -> str | None:
    """Garmin's codes like TIME_TO_RECHARGE or MAINTAINING_1 as words: "Time to recharge"."""
    if not isinstance(code, str) or not code:
        return None
    words = code.rstrip("_0123456789").replace("_", " ").strip().lower()
    return words[:1].upper() + words[1:] if words else None


def _clean(d: dict) -> dict:
    return {k: v for k, v in d.items() if v not in (None, "", [], {})}


def _client(tokens: str) -> Garmin:
    """Open a session from stored tokens (refreshing them if they are about to expire)."""
    if not tokens:
        raise BridgeError(401, "not_connected")
    g = Garmin(retry_attempts=1)
    try:
        g.login(tokens)
    except GarminConnectAuthenticationError as e:
        raise BridgeError(401, "auth", str(e)[:200]) from e
    return g


def _wrap(fn):
    """Map library errors to clear codes the API can show."""
    try:
        return fn()
    except BridgeError:
        raise
    except GarminConnectAuthenticationError as e:
        raise BridgeError(401, "auth", str(e)[:200]) from e
    except GarminConnectTooManyRequestsError as e:
        raise BridgeError(429, "rate_limited", str(e)[:200]) from e
    except GarminConnectConnectionError as e:
        raise BridgeError(502, "garmin_unreachable", str(e)[:200]) from e


# ---------------------------------------------------------------- handlers

def login(body: dict) -> dict:
    email, password = body.get("email", ""), body.get("password", "")
    if not email or not password:
        raise BridgeError(400, "missing_credentials")
    g = Garmin(email=email, password=password, return_on_mfa=True, retry_attempts=1)
    status, state = _wrap(lambda: g.login())
    if status == "needs_mfa":
        return {"mfa": True, "state": state}
    return {"tokens": g.client.dumps(), "name": g.full_name or g.display_name}


def login_mfa(body: dict) -> dict:
    state, code = body.get("state"), str(body.get("code", "")).strip()
    if not state or not code:
        raise BridgeError(400, "missing_code")
    g = Garmin(retry_attempts=1)
    _wrap(lambda: g.resume_login(state, code))
    return {"tokens": g.client.dumps(), "name": g.full_name or g.display_name}


def day(body: dict) -> dict:
    """Recovery and body data for one or more days (YYYY-MM-DD)."""
    g = _client(body.get("tokens", ""))
    days = body.get("dates") or [date.today().isoformat()]
    out = []
    for d in days[:31]:
        res: dict[str, Any] = {"date": d}
        errors: dict[str, str] = {}

        def safe(name: str, fn):
            try:
                return _wrap(fn)
            except BridgeError as e:
                if e.code == "auth":
                    raise
                errors[name] = e.code
                return None
            except Exception as e:  # noqa: BLE001
                errors[name] = str(e)[:120]
                return None

        sleep = safe("sleep", lambda: g.get_sleep_data(d))
        if sleep:
            s = sleep.get("dailySleepDTO") or {}
            res.update(
                sleep_s=s.get("sleepTimeSeconds"),
                sleep_score=_get(s, "sleepScores", "overall", "value"),
                deep_min=_r((s.get("deepSleepSeconds") or 0) / 60, 0) if s.get("deepSleepSeconds") is not None else None,
                rem_min=_r((s.get("remSleepSeconds") or 0) / 60, 0) if s.get("remSleepSeconds") is not None else None,
                awake_min=_r((s.get("awakeSleepSeconds") or 0) / 60, 0) if s.get("awakeSleepSeconds") is not None else None,
            )
        hrv = safe("hrv", lambda: g.get_hrv_data(d))
        if hrv:
            h = hrv.get("hrvSummary") or {}
            res.update(
                hrv_ms=h.get("lastNightAvg"),
                hrv_7d_avg_ms=h.get("weeklyAvg"),
                hrv_status=_phrase(h.get("status")),
                hrv_baseline_low=_get(h, "baseline", "balancedLow"),
                hrv_baseline_high=_get(h, "baseline", "balancedUpper"),
            )
        stats = safe("daily", lambda: g.get_stats(d))
        if stats:
            res.update(
                resting_hr=stats.get("restingHeartRate"),
                stress=stats.get("averageStressLevel"),
                body_battery=stats.get("bodyBatteryAtWakeTime") or stats.get("bodyBatteryHighestValue"),
                steps=stats.get("totalSteps"),
                active_kcal=stats.get("activeKilocalories"),
            )
        tr = safe("readiness", lambda: g.get_training_readiness(d))
        if tr:
            t = tr[0] if isinstance(tr, list) else tr
            res.update(
                readiness=t.get("score"),
                readiness_level=t.get("level"),
                readiness_note=_phrase(t.get("feedbackShort")),
                recovery_time_h=_r((t.get("recoveryTime") or 0) / 60, 1) if t.get("recoveryTime") else None,
            )
        mm = safe("vo2max", lambda: g.get_max_metrics(d))
        if mm:
            first = mm[0] if isinstance(mm, list) and mm else mm
            res.update(vo2max=_get(first, "generic", "vo2MaxPreciseValue") or _get(first, "generic", "vo2MaxValue"))
        ts = safe("training_status", lambda: g.get_training_status(d))
        if ts:
            latest = _get(ts, "mostRecentTrainingStatus", "latestTrainingStatusData") or {}
            first = next(iter(latest.values()), {}) if isinstance(latest, dict) else {}
            res.update(
                training_status=_phrase(first.get("trainingStatusFeedbackPhrase")),
                acute_load=_get(first, "acuteTrainingLoadDTO", "dailyTrainingLoadAcute"),
            )
        body_comp = safe("weight", lambda: g.get_body_composition(d, d))
        if body_comp:
            w = (body_comp.get("dateWeightList") or [{}])[-1]
            if w.get("weight"):
                res.update(weight_kg=_r(w["weight"] / 1000, 1), body_fat_pct=_r(w.get("bodyFat")))
        if errors:
            res["errors"] = errors
        out.append(_clean(res))
    return {"days": out, "tokens": g.client.dumps()}


STRENGTH = ("strength", "fitness", "training", "hiit")


def activities(body: dict) -> dict:
    """Activities between two dates, with exercise sets for strength workouts."""
    g = _client(body.get("tokens", ""))
    start = body.get("start") or (date.today() - timedelta(days=7)).isoformat()
    end = body.get("end") or date.today().isoformat()
    rows = _wrap(lambda: g.get_activities_by_date(start, end)) or []
    out = []
    for a in rows[:200]:
        sport = _get(a, "activityType", "typeKey", default="") or ""
        item = _clean({
            "id": str(a.get("activityId")),
            "start_local": a.get("startTimeLocal"),
            "name": a.get("activityName"),
            "type": sport,
            "duration_s": _r(a.get("duration"), 0),
            "moving_s": _r(a.get("movingDuration"), 0),
            "distance_m": _r(a.get("distance"), 0),
            "avg_hr": a.get("averageHR"),
            "max_hr": a.get("maxHR"),
            "calories": _r(a.get("calories"), 0),
            "aerobic_te": _r(a.get("aerobicTrainingEffect")),
            "anaerobic_te": _r(a.get("anaerobicTrainingEffect")),
            "training_load": _r(a.get("activityTrainingLoad")),
            "avg_speed_ms": _r(a.get("averageSpeed"), 3),
            "pool_length_m": _r((a.get("poolLength") or 0) / 100, 1) if a.get("poolLength") else None,  # API gives cm
        })
        if any(k in sport for k in STRENGTH):
            try:
                sets = _wrap(lambda: g.get_activity_exercise_sets(a.get("activityId"))) or {}
                sets_out = [
                    _clean({
                        "exercise": _get(s, "exercises", 0, "name") or _get(s, "exercises", 0, "category"),
                        "reps": s.get("repetitionCount"),
                        "weight_kg": _r((s.get("weight") or 0) / 1000, 1) if s.get("weight") else None,  # grams
                    })
                    for s in sets.get("exerciseSets", []) or []
                    if s.get("setType") == "ACTIVE"
                ]
                # Watches often save a whole workout as one unnamed set: that's no set data at all.
                known = [x for x in sets_out if x.get("exercise") not in (None, "UNKNOWN")]
                if known:
                    item["sets"] = known
            except BridgeError as e:
                if e.code == "auth":
                    raise
        out.append(item)
    return {"activities": out, "tokens": g.client.dumps()}




# ---------------------------------------------------------------- workouts to the watch

_STEP_TYPES = {
    "warmup": (gw.StepType.WARMUP, "warmup"),
    "cooldown": (gw.StepType.COOLDOWN, "cooldown"),
    "interval": (gw.StepType.INTERVAL, "interval"),
    "recovery": (gw.StepType.RECOVERY, "recovery"),
    "rest": (gw.StepType.REST, "rest"),
    "other": (gw.StepType.OTHER, "other"),
}
_SPORTS = {
    "running": (gw.RunningWorkout, None),
    "cycling": (gw.CyclingWorkout, None),
    "swimming": (gw.SwimmingWorkout, None),
    "strength": (gw.StrengthWorkout, None),
    "cardio": (gw.BaseWorkout, {"sportTypeId": gw.SportType.CARDIO_TRAINING, "sportTypeKey": "cardio_training"}),
    "hiit": (gw.BaseWorkout, {"sportTypeId": gw.SportType.HIIT, "sportTypeKey": "hiit"}),
    "mobility": (gw.BaseWorkout, {"sportTypeId": gw.SportType.MOBILITY, "sportTypeKey": "mobility"}),
    "yoga": (gw.BaseWorkout, {"sportTypeId": gw.SportType.YOGA, "sportTypeKey": "yoga"}),
}
_AVOID = ("banded", "band-assisted", "sandbag", "wheelchair", "kneeling", "single-arm", "one-arm", "assisted", "weighted", "swiss ball", "bosu", "trx")


# Gym names Garmin's catalogue spells differently (or lacks).
_ALIASES = {
    "1 arm row": "dumbbell row",
    "one arm row": "dumbbell row",
    "single arm row": "dumbbell row",
    "one arm dumbbell row": "dumbbell row",
    "ohp": "overhead press",
    "military press": "overhead press",
    "rdl": "romanian deadlift",
    "chin up": "chin-up",
    "pullup": "pull-up",
    "pull up": "pull-up",
    "push up": "push-up",
    "copenhagen plank": "side plank",
    "copenhagen": "side plank",
    "kb swing": "kettlebell swing",
    "kb swings": "kettlebell swing",
}


def _singular(t: str) -> str:
    return " ".join(w[:-1] if len(w) > 2 and w.endswith("s") and not w.endswith(("ss", "us")) else w for w in t.split())


_BY_LOWER = {e["display_name"].lower(): e for e in gx.EXERCISES if e["display_name"].lower() != "unknown"}


def _best(term: str) -> dict | None:
    # Garmin spells "pull-up", "push-up", "step-up", "chin-up", "sit-up" with a hyphen.
    t = re.sub(r"\b(pull|push|step|chin|sit) ups?\b", r"\1-up", term)
    exact = _BY_LOWER.get(t) or _BY_LOWER.get(f"{t}s")
    if exact:
        return exact
    cands = [e for e in gx.find(t) if e["display_name"].lower() != "unknown"]
    if not cands:
        return None

    def score(e: dict) -> tuple:
        plain = e["display_name"].lower().replace("-", " ")
        unwanted = sum(1 for a in _AVOID if a in plain and a not in t)
        return (
            plain != t.replace("-", " "),
            plain not in (f"barbell {t}", f"dumbbell {t}", f"{t}s"),
            unwanted,
            not e.get("exercise"),  # a specific exercise over a bare category
            len(plain),
        )

    return sorted(cands, key=score)[0]


def pick_exercise(term: str) -> dict | None:
    """The Garmin exercise a plain gym name most likely means ("back squat" → Back Squats).

    Tries known aliases, then the full name, then drops leading words ("copenhagen plank" → plank).
    """
    t = " ".join(term.lower().replace("-", " ").split())
    if not t:
        return None
    t = _ALIASES.get(t, _ALIASES.get(_singular(t), t))
    for form in dict.fromkeys((_singular(t), t)):  # singular first: "pull-ups" means the plain pull-up
        words = form.split()
        for i in range(len(words)):
            e = _best(" ".join(words[i:]))
            if e:
                return e
    return None


def _pace(text: str, per_m: float) -> float:
    """"4:50" per km (or per 100 m) → metres per second."""
    m, _, s = str(text).partition(":")
    secs = int(m) * 60 + int(s or 0)
    if secs <= 0:
        raise BridgeError(400, "bad_pace", str(text))
    return per_m / secs


def _target(step: dict, sport: str) -> dict:
    """Pace, heart-rate zone, heart-rate range or power range as library target kwargs."""
    t = None
    if step.get("pace_per_km") and sport == "running":
        fast, slow = step["pace_per_km"][0], step["pace_per_km"][-1]
        t = gw.PaceTarget(lower_limit=min(_pace(fast, 1000), _pace(slow, 1000)), upper_limit=max(_pace(fast, 1000), _pace(slow, 1000)))
    elif step.get("pace_per_100m") and sport == "swimming":
        fast, slow = step["pace_per_100m"][0], step["pace_per_100m"][-1]
        t = gw.PaceTarget(lower_limit=min(_pace(fast, 100), _pace(slow, 100)), upper_limit=max(_pace(fast, 100), _pace(slow, 100)))
    elif step.get("hr_zone"):
        t = gw.HeartRateZoneTarget(zone_number=int(step["hr_zone"]))
    elif step.get("hr_bpm"):
        lo, hi = sorted(step["hr_bpm"])[0], sorted(step["hr_bpm"])[-1]
        t = gw.CustomHeartRateTarget(lower_limit=lo, upper_limit=hi)
    elif step.get("power_w"):
        lo, hi = sorted(step["power_w"])[0], sorted(step["power_w"])[-1]
        t = gw.CustomPowerTarget(lower_limit=lo, upper_limit=hi)
    return gw._target_kwargs(t, None) if t else {}


def build_workout(spec: dict) -> tuple[dict, list[str], int]:
    """Neutral workout spec → Garmin workout JSON. Returns (json, warnings, estimated seconds)."""
    sport = spec.get("sport", "running")
    if sport not in _SPORTS:
        raise BridgeError(400, "unsupported_sport", sport)
    cls, sport_type = _SPORTS[sport]
    order = [0]
    warnings: list[str] = []
    est = [0.0]

    def next_order() -> int:
        order[0] += 1
        return order[0]

    def exec_step(st: dict) -> gw.ExecutableStep:
        kind = st.get("kind", "interval")
        if kind not in _STEP_TYPES:
            raise BridgeError(400, "bad_step", kind)
        type_id, type_key = _STEP_TYPES[kind]
        if st.get("time_s"):
            end, value = {"conditionTypeId": gw.ConditionType.TIME, "conditionTypeKey": "time", "displayOrder": 2, "displayable": True}, float(st["time_s"])
            est[0] += value
        elif st.get("distance_m"):
            end, value = {"conditionTypeId": gw.ConditionType.DISTANCE, "conditionTypeKey": "distance", "displayOrder": 3, "displayable": True}, float(st["distance_m"])
            est[0] += value / (3.0 if sport == "running" else 8.0 if sport == "cycling" else 1.0)
        else:
            end, value = {"conditionTypeId": gw.ConditionType.LAP_BUTTON, "conditionTypeKey": "lap.button", "displayOrder": 1, "displayable": True}, None
        tk = _target(st, sport)
        return gw.ExecutableStep(
            stepOrder=next_order(),
            stepType={"stepTypeId": type_id, "stepTypeKey": type_key, "displayOrder": type_id},
            endCondition=end,
            endConditionValue=value,
            targetType=tk.get("target_type") or {"workoutTargetTypeId": gw.TargetType.NO_TARGET, "workoutTargetTypeKey": "no.target", "displayOrder": 1},
            targetValueOne=tk.get("target_value_one"),
            targetValueTwo=tk.get("target_value_two"),
            zoneNumber=tk.get("zone_number"),
            description=(st.get("note") or None),
        )

    def strength_step(st: dict):
        ex = pick_exercise(st.get("exercise", ""))
        if not ex:
            raise BridgeError(400, "unknown_exercise", st.get("exercise", ""))
        sets, rest = int(st.get("sets") or 1), float(st.get("rest_s") or 90)
        o = next_order()
        if st.get("time_s"):
            group = gw.create_strength_timed_set(ex["category"], step_order=o, sets=sets, duration_seconds=float(st["time_s"]), rest_seconds=rest, exercise_name=ex.get("exercise") or "", weight_kg=st.get("weight_kg"), description=st.get("note"))
            est[0] += sets * (float(st["time_s"]) + rest)
        else:
            group = gw.create_strength_set(ex["category"], step_order=o, sets=sets, reps=int(st.get("reps") or 8), rest_seconds=rest, exercise_name=ex.get("exercise") or "", weight_kg=st.get("weight_kg"), description=st.get("note"))
            est[0] += sets * (int(st.get("reps") or 8) * 4 + rest)
        # Report real substitutions only, not "pull-ups" → "Pull-up".
        same = lambda x: _singular(" ".join(str(x).lower().replace("-", " ").split()))  # noqa: E731
        if same(ex["display_name"]) != same(st.get("exercise", "")):
            warnings.append(f'{st.get("exercise")} → {ex["display_name"]}')
        # Renumber the group's own steps after its order, so every step order stays unique.
        for child in getattr(group, "workoutSteps", []) or []:
            child.stepOrder = next_order()
        return group

    def walk(steps: list[dict]):
        out = []
        for st in steps:
            if "repeat" in st:
                o = next_order()
                children = walk(st.get("steps") or [])
                inner_est = 0
                out.append(gw.create_repeat_group(int(st["repeat"]), children, step_order=o, skip_last_rest_step=st.get("skip_last_rest")))
                del inner_est
            elif st.get("exercise"):
                out.append(strength_step(st))
            else:
                out.append(exec_step(st))
        return out

    # Repeats count their children once while walking; scale the estimate for the iterations.
    def estimate(steps: list[dict]) -> float:
        total = 0.0
        for st in steps:
            if "repeat" in st:
                total += int(st["repeat"]) * estimate(st.get("steps") or [])
            elif st.get("exercise"):
                n = int(st.get("sets") or 1)
                total += n * (float(st.get("time_s") or 0) or int(st.get("reps") or 8) * 4) + n * float(st.get("rest_s") or 90)
            elif st.get("time_s"):
                total += float(st["time_s"])
            elif st.get("distance_m"):
                total += float(st["distance_m"]) / (3.0 if sport == "running" else 8.0 if sport == "cycling" else 1.0)
        return total

    steps = walk(spec.get("steps") or [])
    if not steps:
        raise BridgeError(400, "no_steps")
    seconds = int(estimate(spec.get("steps") or []))
    seg_sport = sport_type or cls.model_fields["sportType"].default_factory()  # type: ignore[misc]
    kwargs: dict[str, Any] = {
        "workoutName": str(spec.get("name") or "open-coach workout")[:80],
        "estimatedDurationInSecs": seconds,
        "description": (spec.get("description") or "")[:1000] or None,
        "workoutSegments": [gw.WorkoutSegment(segmentOrder=1, sportType=seg_sport, workoutSteps=steps)],
    }
    if sport_type:
        kwargs["sportType"] = sport_type
    w = cls(**kwargs)
    data = w.to_dict()
    if sport == "swimming":
        pool = float(spec.get("pool_length_m") or 25)
        data["poolLength"] = pool
        data["poolLengthUnit"] = {"unitId": 1, "unitKey": "meter", "factor": 100.0}
    return data, warnings, seconds


def workout_preview(body: dict) -> dict:
    data, warnings, seconds = build_workout(body.get("workout") or {})
    return {"workout": data, "warnings": warnings, "estimated_s": seconds}


def workout_send(body: dict) -> dict:
    """Upload the workout and, with a date, put it in the Garmin calendar (it then syncs to the watch)."""
    data, warnings, seconds = build_workout(body.get("workout") or {})
    g = _client(body.get("tokens", ""))
    created = _wrap(lambda: g.upload_workout(data)) or {}
    workout_id = created.get("workoutId")
    if not workout_id:
        raise BridgeError(502, "upload_failed", json.dumps(created)[:200])
    scheduled_id = None
    if body.get("date"):
        sched = _wrap(lambda: g.schedule_workout(workout_id, body["date"])) or {}
        scheduled_id = sched.get("workoutScheduleId") or _get(sched, "workout", "workoutScheduleId")
    return {"workout_id": str(workout_id), "scheduled_id": str(scheduled_id) if scheduled_id else None, "warnings": warnings, "estimated_s": seconds, "tokens": g.client.dumps()}


def workout_delete(body: dict) -> dict:
    g = _client(body.get("tokens", ""))
    wid = body.get("workout_id")
    if not wid:
        raise BridgeError(400, "missing_workout_id")
    _wrap(lambda: g.delete_workout(wid))
    return {"deleted": True, "tokens": g.client.dumps()}

def _haversine(a: dict, b: dict) -> float:
    from math import asin, cos, radians, sin, sqrt
    la1, lo1, la2, lo2 = map(radians, (a["lat"], a["lon"], b["lat"], b["lon"]))
    h = sin((la2 - la1) / 2) ** 2 + cos(la1) * cos(la2) * sin((lo2 - lo1) / 2) ** 2
    return 2 * 6_371_000 * asin(sqrt(h))


def _route_points(details: dict) -> list[list]:
    """[lat, lon, elevation m, distance m, seconds from start, heart rate, paused] per point.

    Garmin's simplified polyline has position and time only. Elevation, distance and heart rate
    come from the activity's metric chart, joined by nearest timestamp (distance falls back to
    summing the straight lines between points). "paused" marks points recorded while the timer
    was stopped, so splits can leave pauses out.
    """
    poly = [p for p in (_get(details, "geoPolylineDTO", "polyline") or []) if p.get("valid", True) and p.get("lat") is not None and p.get("lon") is not None]
    if len(poly) < 2:
        return []
    names = [m.get("key") for m in sorted(details.get("metricDescriptors") or [], key=lambda m: m.get("metricsIndex", 0))]
    idx = {k: i for i, k in enumerate(names)}

    def col(row: list, key: str):
        i = idx.get(key)
        return row[i] if i is not None and i < len(row) else None

    chart = []
    if "directTimestamp" in idx:
        for r in details.get("activityDetailMetrics") or []:
            m = r.get("metrics") or []
            ts = col(m, "directTimestamp")
            if ts is not None:
                chart.append((ts, col(m, "directHeartRate"), col(m, "directElevation"), col(m, "sumDistance")))
    chart.sort(key=lambda c: c[0])

    t0 = poly[0].get("time") or 0
    out, j, paused, walked = [], 0, False, 0.0
    for k, p in enumerate(poly):
        t = p.get("time") or t0
        if k:
            walked += _haversine(poly[k - 1], p)
        hr = ele = dist = None
        if chart:
            while j + 1 < len(chart) and abs(chart[j + 1][0] - t) <= abs(chart[j][0] - t):
                j += 1
            if abs(chart[j][0] - t) < 30_000:
                _, hr, ele, dist = chart[j]
        if p.get("timerStop"):
            paused = True
        d = dist if dist is not None else (p.get("distanceInMeters") or walked)
        out.append([round(p["lat"], 5), round(p["lon"], 5), _r(ele if ele is not None else p.get("altitude"), 1), round(d), round((t - t0) / 1000), round(hr) if hr else None, 1 if paused else 0])
        if p.get("timerStart"):
            paused = False
    # Distances must never run backwards (chart and polyline can disagree by a few metres).
    for k in range(1, len(out)):
        out[k][3] = max(out[k][3], out[k - 1][3])
    return out


def activity_route(body: dict) -> dict:
    """The GPS route of one activity, simplified by Garmin to about 1,000 points; empty without GPS."""
    g = _client(body.get("tokens", ""))
    aid = str(body.get("activity_id") or "")
    if not aid.isdigit():
        raise BridgeError(400, "bad_request", "activity_id")
    details = _wrap(lambda: g.get_activity_details(aid, maxchart=1000, maxpoly=1000)) or {}
    return {"points": _route_points(details), "tokens": g.client.dumps()}


ROUTES = {
    "/activity/route": activity_route,
    "/login": login,
    "/login/mfa": login_mfa,
    "/day": day,
    "/activities": activities,
    "/workout/preview": workout_preview,
    "/workout/send": workout_send,
    "/workout/delete": workout_delete,
}


class Handler(BaseHTTPRequestHandler):
    server_version = "open-coach-garmin"

    def _send(self, status: int, payload: dict) -> None:
        data = json.dumps(payload, default=str).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/health":
            return self._send(200, {"ok": True})
        self._send(404, {"error": "not_found"})

    def do_POST(self) -> None:  # noqa: N802
        if not SECRET or not hmac.compare_digest(self.headers.get("x-bridge-secret", ""), SECRET):
            return self._send(403, {"error": "forbidden"})
        fn = ROUTES.get(self.path)
        if not fn:
            return self._send(404, {"error": "not_found"})
        try:
            length = int(self.headers.get("content-length", "0"))
            body = json.loads(self.rfile.read(min(length, 1_000_000)) or b"{}")
            self._send(200, fn(body))
        except BridgeError as e:
            self._send(e.status, {"error": e.code, "detail": e.detail})
        except Exception as e:  # noqa: BLE001
            log.exception("bridge error on %s", self.path)
            self._send(500, {"error": "bridge_error", "detail": str(e)[:200]})

    def log_message(self, fmt: str, *args: Any) -> None:  # requests only, never bodies
        log.info("%s %s", self.command, self.path)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
    logging.getLogger("garminconnect").setLevel(logging.WARNING)
    if not SECRET:
        raise SystemExit("GARMIN_BRIDGE_SECRET is not set")
    host = os.environ.get("GARMIN_BRIDGE_HOST", "0.0.0.0")
    port = int(os.environ.get("GARMIN_BRIDGE_PORT", "8001"))
    log.info("listening on %s:%s", host, port)
    ThreadingHTTPServer((host, port), Handler).serve_forever()


if __name__ == "__main__":
    main()
