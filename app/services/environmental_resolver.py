"""
Legitimate Environmental Feature Resolver
=========================================
Resolves real meteorological and terrain features for coordinates inside
Northeast India (NER) from:
1. Local database SensorReading telemetry (within 35 km, recent 30 days), or
2. Live Open-Meteo forecast/historical daily precipitation & Copernicus DEM
   elevation API (explicit opt-in via resolve_live=True).

Never fabricates arbitrary rainfall or terrain constants when sources are
unavailable. Returns None cleanly if insufficient real observations exist.
"""
from datetime import datetime, timedelta, timezone
import logging
import math
from typing import Any, Optional

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.sensor import Sensor, SensorReading
from app.services.prediction_service import is_within_ner_coverage

logger = logging.getLogger(__name__)

OPEN_METEO_FORECAST_URL = "https://api.open-meteo.com/v1/forecast"


def _haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    r = 6371.0
    dlat = math.radians(lat2 - lat1)
    dlng = math.radians(lng2 - lng1)
    a = (
        math.sin(dlat / 2) ** 2
        + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) * math.sin(dlng / 2) ** 2
    )
    return r * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


async def resolve_sensor_features(
    db: AsyncSession,
    lat: float,
    lng: float,
    radius_km: float = 35.0,
) -> Optional[dict[str, Any]]:
    """Aggregate real nearby SensorReading rainfall values if recent observations exist."""
    sensor_res = await db.execute(select(Sensor).where(Sensor.is_active.is_(True)))
    sensors = [
        s for s in sensor_res.scalars().all()
        if s.lat is not None and s.lng is not None and _haversine_km(lat, lng, s.lat, s.lng) <= radius_km
    ]
    if not sensors:
        return None

    nearest_sensor = min(sensors, key=lambda s: _haversine_km(lat, lng, s.lat, s.lng))
    cutoff = datetime.utcnow() - timedelta(days=30)
    reading_res = await db.execute(
        select(SensorReading)
        .where(SensorReading.sensor_id == nearest_sensor.id, SensorReading.timestamp >= cutoff)
        .order_by(SensorReading.timestamp.desc())
        .limit(200)
    )
    readings = reading_res.scalars().all()
    if not readings:
        return None

    now = datetime.utcnow()
    rain_24h = 0.0
    rain_prev = 0.0
    rain_3d = 0.0
    rain_7d = 0.0
    rain_14d = 0.0
    rain_30d = 0.0
    has_rain = False

    for r in readings:
        if r.rainfall_mm is None:
            continue
        has_rain = True
        age_hours = max(0.0, (now - r.timestamp.replace(tzinfo=None)).total_seconds() / 3600.0)
        val = max(0.0, float(r.rainfall_mm))
        if age_hours <= 24.0:
            rain_24h += val
        elif age_hours <= 48.0:
            rain_prev += val
        if age_hours <= 72.0:
            rain_3d += val
        if age_hours <= 168.0:
            rain_7d += val
        if age_hours <= 336.0:
            rain_14d += val
        if age_hours <= 720.0:
            rain_30d += val

    if not has_rain:
        return None

    return {
        "rainfall_24h": round(rain_24h, 2),
        "rainfall_previous_day": round(rain_prev, 2),
        "rainfall_3day": round(rain_3d, 2),
        "rainfall_7day": round(rain_7d, 2),
        "rainfall_14day": round(rain_14d, 2),
        "rainfall_30day": round(rain_30d, 2),
        "source": f"sensor:{nearest_sensor.id}",
    }


async def fetch_open_meteo_features(lat: float, lng: float, timeout_seconds: float = 4.0) -> Optional[dict[str, Any]]:
    """
    Fetch real daily precipitation history (past 30 days + current day) and DEM elevation
    from Open-Meteo for legitimate ML inference inside Northeast India.
    Returns None cleanly on timeout or upstream error.
    """
    if not is_within_ner_coverage(lat, lng):
        return None

    params = {
        "latitude": round(lat, 5),
        "longitude": round(lng, 5),
        "daily": "precipitation_sum",
        "past_days": 30,
        "forecast_days": 1,
        "timezone": "Asia/Kolkata",
    }

    try:
        async with httpx.AsyncClient(timeout=timeout_seconds) as client:
            resp = await client.get(OPEN_METEO_FORECAST_URL, params=params)
            if resp.status_code != 200:
                logger.warning("[ENV_RESOLVER] Open-Meteo returned HTTP %s", resp.status_code)
                return None
            payload = resp.json()
    except Exception as exc:
        logger.warning("[ENV_RESOLVER] Open-Meteo unavailable: %s", exc)
        return None

    daily = payload.get("daily") or {}
    precip_raw = daily.get("precipitation_sum") or []
    precip = [max(0.0, float(v)) if v is not None else 0.0 for v in precip_raw]
    if len(precip) < 4:
        return None

    # Last entry corresponds to current day forecast/accumulation; preceding entries are past days
    r24 = precip[-1]
    r_prev = precip[-2]
    r_lag2 = precip[-3]
    r_lag3 = precip[-4]

    features: dict[str, Any] = {
        "rainfall_24h": round(r24, 2),
        "rainfall_previous_day": round(r_prev, 2),
        "rainfall_2day_lag": round(r_lag2, 2),
        "rainfall_3day_lag": round(r_lag3, 2),
        "rainfall_3day": round(sum(precip[-3:]), 2),
        "rainfall_7day": round(sum(precip[-7:]), 2),
        "rainfall_14day": round(sum(precip[-14:]), 2),
        "rainfall_30day": round(sum(precip[-30:]), 2),
        "source": "open-meteo-dem-precip",
    }

    elevation = payload.get("elevation")
    if isinstance(elevation, (int, float)) and math.isfinite(float(elevation)):
        features["elevation_mean_m"] = round(float(elevation), 1)

    return features
