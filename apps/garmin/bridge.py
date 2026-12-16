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
import logging
import os
from datetime import date, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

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


ROUTES = {"/login": login, "/login/mfa": login_mfa, "/day": day, "/activities": activities}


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
