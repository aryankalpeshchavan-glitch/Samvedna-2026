from datetime import datetime, timezone
import math
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select

from app.core.database import get_db
from app.core.config import settings
from app.core.auth import get_current_user, get_current_user_optional
from app.models.risk import RiskZone
from app.models.user import User
from app.schemas.risk import (
    RiskZoneOut,
    RiskExplainOut,
    RiskPredictionRequest,
    RiskPredictionResponse,
    RiskCoverageOut,
    CurrentRiskResponse,
)
from app.services.prediction_service import (
    prediction_service,
    classify_risk_level,
    is_within_ner_coverage,
    NER_COVERAGE_MESSAGE,
)
from app.services.environmental_resolver import (
    resolve_sensor_features,
    fetch_open_meteo_features,
    _haversine_km,
)

router = APIRouter(prefix="/risk", tags=["risk"])


def parse_horizon(horizon_str: str) -> int:
    """Validate and parse horizon string into hours. Returns 422 if invalid."""
    if not horizon_str or len(horizon_str) < 2:
        raise HTTPException(status_code=422, detail="Invalid horizon format")
    unit = horizon_str[-1]
    if unit not in ("h", "d", "m"):
        raise HTTPException(
            status_code=422,
            detail="Unknown horizon unit. Use 'h', 'd', or 'm'.",
        )
    try:
        val = int(horizon_str[:-1])
    except ValueError:
        raise HTTPException(
            status_code=422,
            detail="Horizon value must be an integer.",
        )
    if val < 0:
        raise HTTPException(status_code=422, detail="Horizon value must be positive")
    if unit == "h":
        return val
    elif unit == "d":
        return val * 24
    elif unit == "m":
        return max(1, val // 60)
    return 24


def parse_bbox(bbox_str: str) -> tuple[float, float, float, float]:
    """Validate and parse bounding box string: south,west,north,east. Returns 422 if invalid."""
    parts = bbox_str.split(",")
    if len(parts) != 4:
        raise HTTPException(
            status_code=422,
            detail="bbox must have 4 comma-separated values: south,west,north,east",
        )
    try:
        south, west, north, east = (float(p.strip()) for p in parts)
    except ValueError:
        raise HTTPException(
            status_code=422,
            detail="bbox coordinates must be numbers",
        )
    if not (-90.0 <= south <= 90.0 and -90.0 <= north <= 90.0):
        raise HTTPException(
            status_code=422,
            detail="Latitude must be between -90 and 90",
        )
    if not (-180.0 <= west <= 180.0 and -180.0 <= east <= 180.0):
        raise HTTPException(
            status_code=422,
            detail="Longitude must be between -180 and 180",
        )
    if south > north:
        raise HTTPException(
            status_code=422,
            detail="south must be <= north",
        )
    return south, west, north, east


@router.get("", response_model=list[RiskZoneOut])
async def get_risk_zones(
    bbox: Optional[str] = None,
    horizon: str = "24h",
    db: AsyncSession = Depends(get_db),
    current_user: Optional[User] = Depends(get_current_user_optional),
):
    """
    Return stored/cached risk zones for map visualization.
    Filters by bbox and prediction horizon.
    """
    horizon_hours = parse_horizon(horizon)
    parsed_bbox = parse_bbox(bbox) if bbox else None

    query = select(RiskZone).where(RiskZone.horizon_hours <= horizon_hours)
    result = await db.execute(query)
    zones = result.scalars().all()

    filtered = []
    for z in zones:
        if parsed_bbox and z.lat is not None and z.lng is not None:
            south, west, north, east = parsed_bbox
            if not (south <= z.lat <= north and west <= z.lng <= east):
                continue
        filtered.append(z)

    now = datetime.now(timezone.utc)
    return [
        RiskZoneOut(
            id=z.id,
            risk_score=z.risk_score,
            horizon_hours=z.horizon_hours,
            top_features=z.top_features or {},
            data_label=(
                "stale"
                if (now - z.computed_at.replace(tzinfo=timezone.utc)).total_seconds()
                > settings.RISK_FRESHNESS_MINUTES * 60
                else z.data_label
            ),
            computed_at=z.computed_at,
            lat=z.lat,
            lng=z.lng,
            confidence=z.confidence,
            model_version=z.model_version,
            risk_level=classify_risk_level(z.risk_score),
        )
        for z in sorted(filtered, key=lambda z: z.risk_score, reverse=True)
    ]


@router.post("", response_model=RiskPredictionResponse)
async def predict_risk(
    data: RiskPredictionRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """
    POST /risk:
    Dispatches to PredictionService for canonical ML prediction.
    Persists prediction in RiskZone table as geospatial cache.
    Resolves legitimate environmental features if resolve_live=True inside NER coverage,
    otherwise falls back to cached RiskZone if available.
    Raises 422 on invalid features or outside-coverage requests without explicit features.
    Raises 503 RISK_SERVICE_UNAVAILABLE if no data or model available.
    """
    if not (math.isfinite(data.lat) and math.isfinite(data.lng)):
        raise HTTPException(status_code=422, detail="Coordinates must be finite numbers")

    features_to_use = data.features
    input_source = "request_features" if data.features else None

    if not features_to_use and data.resolve_live and is_within_ner_coverage(data.lat, data.lng):
        sensor_feats = await resolve_sensor_features(db, data.lat, data.lng)
        if sensor_feats:
            input_source = sensor_feats.pop("source", "sensor_telemetry")
            features_to_use = sensor_feats
        else:
            live_feats = await fetch_open_meteo_features(data.lat, data.lng)
            if live_feats:
                input_source = live_feats.pop("source", "open-meteo-dem-precip")
                features_to_use = live_feats

    prediction = None
    if features_to_use:
        try:
            prediction = prediction_service.predict_hazard(
                lat=data.lat,
                lng=data.lng,
                features=features_to_use,
                horizon_hours=data.horizon_hours or 24,
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc))

    if prediction is not None:
        # Cache in RiskZone table
        zone = RiskZone(
            lat=data.lat,
            lng=data.lng,
            risk_score=prediction.risk_score,
            horizon_hours=data.horizon_hours or 24,
            top_features=prediction.feature_attributions or {},
            data_label=prediction.data_status,
            confidence=prediction.confidence,
            model_version=prediction.model_version,
        )
        db.add(zone)
        await db.flush()
        await db.refresh(zone)

        return RiskPredictionResponse(
            risk_score=prediction.risk_score,
            risk_level=prediction.risk_level,
            confidence=prediction.confidence,
            drivers=prediction.drivers,
            data_status=prediction.data_status,
            model_version=prediction.model_version,
            feature_attributions=prediction.feature_attributions,
            state=prediction.state,
            district=prediction.district,
            threshold=prediction.threshold,
            early_warning=prediction.early_warning,
            prediction_time=prediction.prediction_time,
            input_source=input_source,
        )

    # Fallback to stored RiskZone cache
    result = await db.execute(
        select(RiskZone).order_by(RiskZone.computed_at.desc()).limit(50)
    )
    zones = result.scalars().all()
    zone = None
    if zones:
        zones_with_coords = [z for z in zones if z.lat is not None and z.lng is not None]
        if zones_with_coords:
            zone = min(zones_with_coords, key=lambda z: _haversine_km(data.lat, data.lng, z.lat, z.lng))
        else:
            zone = zones[0]

    if not zone:
        raise HTTPException(
            status_code=503,
            detail="Risk service unavailable: no risk data or ML model found",
            headers={"X-Error-Code": "RISK_SERVICE_UNAVAILABLE"},
        )

    if not is_within_ner_coverage(data.lat, data.lng):
        raise HTTPException(
            status_code=422,
            detail=NER_COVERAGE_MESSAGE,
            headers={"X-Error-Code": "OUTSIDE_COVERAGE"},
        )

    risk_score = zone.risk_score
    risk_level = classify_risk_level(risk_score)
    features = zone.top_features or data.features or {}
    drivers = (
        list(features.keys())[:3]
        if features
        else ["rainfall_24h", "rainfall_7day", "rainfall_3day"]
    )

    now = datetime.now(timezone.utc)
    is_stale = (
        now - zone.computed_at.replace(tzinfo=timezone.utc)
    ).total_seconds() > settings.RISK_FRESHNESS_MINUTES * 60
    data_status = "stale" if is_stale else zone.data_label

    confidence = (
        zone.confidence
        if zone.confidence is not None
        else round(max(risk_score, 1.0 - risk_score), 4)
    )

    return RiskPredictionResponse(
        risk_score=risk_score,
        risk_level=risk_level,
        confidence=confidence,
        drivers=drivers,
        data_status=data_status,
        model_version=zone.model_version,
        feature_attributions=features if isinstance(features, dict) else None,
        threshold=prediction_service._threshold,
        early_warning=(risk_score >= prediction_service._threshold),
        prediction_time=zone.computed_at.replace(tzinfo=timezone.utc).isoformat() if zone.computed_at else None,
        input_source="cached_risk_zone",
    )


@router.get("/coverage", response_model=RiskCoverageOut)
async def assess_location_coverage(
    lat: float = Query(..., ge=-90, le=90),
    lng: float = Query(..., ge=-180, le=180),
    resolve_live: bool = Query(True),
    db: AsyncSession = Depends(get_db),
    current_user: Optional[User] = Depends(get_current_user_optional),
):
    """
    Read-only location risk & coverage assessment for "My Area" / citizen lookup.
    Checks NER coverage first; resolves legitimate sensor/weather observations or
    nearby stored RiskZone without fabricating default predictions.
    """
    if not (math.isfinite(lat) and math.isfinite(lng)):
        raise HTTPException(status_code=422, detail="Coordinates must be finite numbers")

    if not is_within_ner_coverage(lat, lng):
        return RiskCoverageOut(
            in_coverage=False,
            data_status="outside_coverage",
            message=NER_COVERAGE_MESSAGE,
            lat=lat,
            lng=lng,
        )

    # 1. Resolve legitimate environmental features (sensors first, then optional live meteorological API)
    input_source = None
    resolved_features = await resolve_sensor_features(db, lat, lng)
    if resolved_features:
        input_source = resolved_features.pop("source", "sensor_telemetry")
    elif resolve_live:
        resolved_features = await fetch_open_meteo_features(lat, lng)
        if resolved_features:
            input_source = resolved_features.pop("source", "open-meteo-dem-precip")

    if resolved_features:
        prediction = prediction_service.predict_hazard(
            lat=lat,
            lng=lng,
            features=resolved_features,
            horizon_hours=24,
        )
        if prediction is not None:
            return RiskCoverageOut(
                in_coverage=True,
                data_status=prediction.data_status,
                message="ML hazard assessment computed from verified environmental inputs.",
                lat=lat,
                lng=lng,
                environmental_inputs=resolved_features,
                prediction=RiskPredictionResponse(
                    risk_score=prediction.risk_score,
                    risk_level=prediction.risk_level,
                    confidence=prediction.confidence,
                    drivers=prediction.drivers,
                    data_status=prediction.data_status,
                    model_version=prediction.model_version,
                    feature_attributions=prediction.feature_attributions,
                    threshold=prediction.threshold,
                    early_warning=prediction.early_warning,
                    prediction_time=prediction.prediction_time,
                    input_source=input_source,
                ),
            )

    # 2. Fallback to nearest stored RiskZone within 50 km
    zones_res = await db.execute(select(RiskZone).order_by(RiskZone.computed_at.desc()).limit(100))
    zones = zones_res.scalars().all()
    nearest_zone = None
    nearest_dist = float("inf")
    for z in zones:
        if z.lat is not None and z.lng is not None:
            d = _haversine_km(lat, lng, z.lat, z.lng)
            if d <= 50.0 and d < nearest_dist:
                nearest_dist = d
                nearest_zone = z

    if nearest_zone is not None:
        now = datetime.now(timezone.utc)
        is_stale = (
            now - nearest_zone.computed_at.replace(tzinfo=timezone.utc)
        ).total_seconds() > settings.RISK_FRESHNESS_MINUTES * 60
        zone_status = "stale" if is_stale else (nearest_zone.data_label or "cached")
        top_feats = nearest_zone.top_features or {}
        drivers = list(top_feats.keys())[:5] if isinstance(top_feats, dict) and top_feats else list(prediction_service._feature_importances.keys())[:5]
        score = nearest_zone.risk_score
        conf = (
            nearest_zone.confidence
            if nearest_zone.confidence is not None
            else round(max(score, 1.0 - score), 4)
        )
        return RiskCoverageOut(
            in_coverage=True,
            data_status=zone_status,
            message=f"Using nearest monitoring zone ({nearest_dist:.1f} km away).",
            lat=lat,
            lng=lng,
            nearest_zone_distance_km=round(nearest_dist, 2),
            prediction=RiskPredictionResponse(
                risk_score=score,
                risk_level=classify_risk_level(score),
                confidence=conf,
                drivers=drivers,
                data_status=zone_status,
                model_version=nearest_zone.model_version or prediction_service._model_version,
                feature_attributions=top_feats if isinstance(top_feats, dict) else None,
                threshold=prediction_service._threshold,
                early_warning=(score >= prediction_service._threshold),
                prediction_time=nearest_zone.computed_at.replace(tzinfo=timezone.utc).isoformat() if nearest_zone.computed_at else None,
                input_source="cached_risk_zone",
            ),
        )

    # 3. Honest unavailable state — never fabricate a fake prediction
    return RiskCoverageOut(
        in_coverage=True,
        data_status="unavailable",
        message="Live meteorological telemetry and cached risk zones are currently unavailable for this location.",
        lat=lat,
        lng=lng,
        prediction=None,
    )


@router.get("/{zone_id}/explain", response_model=RiskExplainOut)
async def explain_risk_zone(
    zone_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Explain risk drivers for a specific risk zone."""
    result = await db.execute(select(RiskZone).where(RiskZone.id == zone_id))
    zone = result.scalar_one_or_none()
    if not zone:
        raise HTTPException(status_code=404, detail="Risk zone not found")

    features = zone.top_features or {}
    top_3 = (
        sorted(features.items(), key=lambda x: abs(x[1]), reverse=True)[:3]
        if isinstance(features, dict)
        else []
    )
    explanation = (
        "Top risk factors: "
        + ", ".join(f"{k} (impact: {v:.3f})" for k, v in top_3)
        if top_3
        else "No feature explanation available."
    )

    return RiskExplainOut(
        zone_id=zone.id,
        risk_score=zone.risk_score,
        top_features=features if isinstance(features, dict) else {},
        explanation=explanation,
        risk_level=classify_risk_level(zone.risk_score),
    )


@router.get("/current", response_model=CurrentRiskResponse)
async def get_current_risk(
    state: str,
    district: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """
    Return current risk prediction for a district from cached zones or live prediction.
    """
    zone_id = f"{state}::{district}"
    result = await db.execute(select(RiskZone).where(RiskZone.id == zone_id))
    zone = result.scalar_one_or_none()

    if not zone:
        # Check latest zone generally
        result = await db.execute(
            select(RiskZone).order_by(RiskZone.computed_at.desc()).limit(1)
        )
        zone = result.scalar_one_or_none()

    if not zone:
        raise HTTPException(
            status_code=404,
            detail=f"Risk prediction not found for {state}, {district}",
        )

    score = zone.risk_score
    risk_level = classify_risk_level(score)

    now = datetime.now(timezone.utc)
    is_stale = (
        now - zone.computed_at.replace(tzinfo=timezone.utc)
    ).total_seconds() > settings.RISK_FRESHNESS_MINUTES * 60
    data_status = "stale" if is_stale else zone.data_label

    return CurrentRiskResponse(
        state=state,
        district=district,
        risk_score=score,
        risk_level=risk_level,
        prediction_horizon=f"{zone.horizon_hours}h",
        model_version=str(zone.model_version or "xgboost_landslide_24h_200trees"),
        threshold=0.87,
        prediction_time=zone.computed_at.isoformat(),
        data_status=data_status,
    )
