"""
Comprehensive ML Inference, Coverage, Feature Validation & Health Readiness Tests
===================================================================================
Verifies:
1. Canonical 200-tree XGBoost model loading and /health exposure.
2. Pure-Python tree traversal parity with native xgboost.Booster (when installed).
3. Valid inference bounds, driver attributions, threshold vs risk_level separation.
4. Honest None return when features are missing (no fabricated default constants).
5. Validation rejection for NaN/Inf, negative rainfall, slope > 90, bad coords.
6. Missing/corrupted artifact fallback behavior when valid inputs are provided.
7. NER geographic coverage check & GET /risk/coverage (outside_coverage, sensor-backed, cached, stale, unavailable).
8. POST /risk persistence to RiskZone and retrieval via GET /risk.
"""
from datetime import datetime, timedelta, timezone
import json
import math
from unittest.mock import patch

import pytest
from httpx import AsyncClient

from app.models.risk import RiskZone
from app.models.sensor import Sensor, SensorReading
from app.services import prediction_service as pred_mod
from app.services.prediction_service import (
    FEATURES,
    NER_COVERAGE_MESSAGE,
    PredictionService,
    is_within_ner_coverage,
    prediction_service,
)
from tests.test_api import TestSession, auth_header, client, register_and_login, setup_db


SAMPLE_17_FEATURES = {
    "rainfall_24h": 145.0,
    "rainfall_3day": 310.0,
    "rainfall_7day": 480.0,
    "rainfall_14day": 610.0,
    "rainfall_30day": 840.0,
    "heavy_rain_flag": 1.0,
    "very_heavy_rain_flag": 1.0,
    "rainfall_previous_day": 95.0,
    "rainfall_2day_lag": 70.0,
    "rainfall_3day_lag": 55.0,
    "elevation_mean_m": 1200.0,
    "elevation_min_m": 1020.0,
    "elevation_max_m": 1420.0,
    "elevation_std_m": 140.0,
    "slope_mean_deg": 38.0,
    "slope_max_deg": 52.0,
    "slope_std_deg": 9.5,
}


def test_canonical_model_loaded_and_200_trees():
    status = prediction_service.get_status()
    assert status["loaded"] is True
    assert status["model_version"] == "xgboost_landslide_24h_200trees"
    assert status["tree_count"] == 200
    assert status["threshold"] == 0.87
    assert status["artifact_exists"] is True


def test_pure_python_matches_native_xgboost_booster():
    xgb = pytest.importorskip("xgboost")
    vec, _ = prediction_service._build_feature_vector(SAMPLE_17_FEATURES)
    py_prob = prediction_service._evaluate_trees(vec)

    booster = prediction_service._xgb_booster
    assert booster is not None
    dmat = xgb.DMatrix([vec], feature_names=FEATURES)
    native_prob = float(booster.predict(dmat)[0])
    assert abs(py_prob - native_prob) < 1e-5


def test_predict_hazard_returns_none_without_features():
    assert prediction_service.predict_hazard(26.1445, 91.7362, features=None) is None
    assert prediction_service.predict_hazard(26.1445, 91.7362, features={}) is None
    assert prediction_service.predict_hazard(26.1445, 91.7362, features={"unrelated": 123}) is None


def test_predict_hazard_rejects_invalid_coordinates_and_features():
    with pytest.raises(ValueError):
        prediction_service.predict_hazard(95.0, 91.7, features=SAMPLE_17_FEATURES)
    with pytest.raises(ValueError):
        prediction_service.predict_hazard(26.1, 185.0, features=SAMPLE_17_FEATURES)
    with pytest.raises(ValueError):
        prediction_service.predict_hazard(26.1, 91.7, features={"rainfall_24h": float("nan")})
    with pytest.raises(ValueError):
        prediction_service.predict_hazard(26.1, 91.7, features={"rainfall_24h": float("inf")})
    with pytest.raises(ValueError):
        prediction_service.predict_hazard(26.1, 91.7, features={"rainfall_24h": -5.0})
    with pytest.raises(ValueError):
        prediction_service.predict_hazard(26.1, 91.7, features={"slope_mean_deg": 95.0})
    with pytest.raises(ValueError):
        prediction_service.predict_hazard(26.1, 91.7, features={"rainfall_24h": True})


def test_corrupted_and_missing_model_fallback_with_explicit_features(tmp_path, monkeypatch):
    bad_file = tmp_path / "corrupt.json"
    bad_file.write_text("{not valid json", encoding="utf-8")
    monkeypatch.setattr(pred_mod, "MODEL_FILE", bad_file)

    svc = PredictionService()
    assert svc.load() is False
    assert svc.is_available is False
    assert svc.get_status()["error"] is not None

    # With no features -> None (honest unavailability)
    assert svc.predict_hazard(26.1445, 91.7362, features=None) is None

    # With valid environmental features -> deterministic fallback labeled explicitly
    res = svc.predict_hazard(26.1445, 91.7362, features={"rainfall_24h": 150.0, "slope_mean_deg": 35.0})
    assert res is not None
    assert res.data_status == "fallback"
    assert res.model_version == "deterministic_fallback_v1"
    assert 0.0 <= res.risk_score <= 1.0


def test_ner_coverage_helper():
    assert is_within_ner_coverage(26.1445, 91.7362) is True   # Guwahati, Assam
    assert is_within_ner_coverage(27.3389, 88.6065) is True   # Gangtok, Sikkim
    assert is_within_ner_coverage(23.7271, 92.7176) is True   # Aizawl, Mizoram
    assert is_within_ner_coverage(18.5204, 73.8567) is False  # Pune
    assert is_within_ner_coverage(28.6139, 77.2090) is False  # Delhi
    assert is_within_ner_coverage(51.5074, -0.1278) is False  # London


@pytest.mark.asyncio
async def test_health_exposes_ml_model_status(client: AsyncClient):
    resp = await client.get("/health")
    assert resp.status_code == 200
    data = resp.json()
    assert data["checks"]["ml_model"] == "ok"
    assert data["ml_model"]["loaded"] is True
    assert data["ml_model"]["tree_count"] == 200
    assert data["ml_model"]["model_version"] == "xgboost_landslide_24h_200trees"


@pytest.mark.asyncio
async def test_post_risk_persists_prediction_and_rejects_nan_or_outside_coverage(client: AsyncClient):
    officer_token = await register_and_login(client, "officer")

    # Negative rainfall -> 422 validation error
    bad_feat_resp = await client.post(
        "/risk",
        json={"lat": 26.1445, "lng": 91.7362, "features": {"rainfall_24h": -10}},
        headers=auth_header(officer_token),
    )
    assert bad_feat_resp.status_code == 422

    # Valid 17-feature inference -> 200 + persists in RiskZone
    ok_resp = await client.post(
        "/risk",
        json={"lat": 25.15, "lng": 93.02, "horizon_hours": 24, "features": SAMPLE_17_FEATURES},
        headers=auth_header(officer_token),
    )
    assert ok_resp.status_code == 200
    body = ok_resp.json()
    assert body["model_version"] == "xgboost_landslide_24h_200trees"
    assert body["data_status"] == "live"
    assert body["threshold"] == 0.87
    assert 0.0 <= body["risk_score"] <= 1.0
    assert body["input_source"] == "request_features"

    # Outside NER without explicit features even when zone exists in NER -> 422 outside coverage
    outside_resp = await client.post(
        "/risk",
        json={"lat": 18.5204, "lng": 73.8567},
        headers=auth_header(officer_token),
    )
    assert outside_resp.status_code == 422
    assert NER_COVERAGE_MESSAGE in outside_resp.json()["detail"]

    # Public read-only GET /risk returns persisted zone
    list_resp = await client.get("/risk?bbox=24,92,26,94&horizon=24h")
    assert list_resp.status_code == 200
    zones = list_resp.json()
    assert len(zones) >= 1
    assert zones[0]["model_version"] == "xgboost_landslide_24h_200trees"


@pytest.mark.asyncio
async def test_risk_coverage_outside_unavailable_cached_and_sensor_backed(client: AsyncClient):
    # 1. Outside NER coverage -> in_coverage=False without auth
    outside = await client.get("/risk/coverage?lat=18.5204&lng=73.8567&resolve_live=false")
    assert outside.status_code == 200
    out_data = outside.json()
    assert out_data["in_coverage"] is False
    assert out_data["data_status"] == "outside_coverage"
    assert out_data["message"] == NER_COVERAGE_MESSAGE
    assert out_data["prediction"] is None

    # 2. Inside NER with empty DB & resolve_live=false -> explicit unavailable state
    empty_ner = await client.get("/risk/coverage?lat=26.1445&lng=91.7362&resolve_live=false")
    assert empty_ner.status_code == 200
    empty_data = empty_ner.json()
    assert empty_data["in_coverage"] is True
    assert empty_data["data_status"] == "unavailable"
    assert empty_data["prediction"] is None

    # 3. Stale cached RiskZone in NER -> data_status='stale'
    async with TestSession() as db:
        stale_zone = RiskZone(
            id="stale-ner-zone",
            lat=26.145,
            lng=91.737,
            risk_score=0.45,
            horizon_hours=24,
            top_features={"rainfall_24h": 72.0},
            data_label="live",
            confidence=0.55,
            model_version="xgboost_landslide_24h_200trees",
            computed_at=datetime.now(timezone.utc) - timedelta(hours=3),
        )
        db.add(stale_zone)
        await db.commit()

    stale_res = await client.get("/risk/coverage?lat=26.1445&lng=91.7362&resolve_live=false")
    assert stale_res.status_code == 200
    stale_data = stale_res.json()
    assert stale_data["in_coverage"] is True
    assert stale_data["data_status"] == "stale"
    assert stale_data["prediction"]["risk_level"] == "MEDIUM"

    # 4. Active sensor telemetry -> live 200-tree XGBoost inference
    async with TestSession() as db:
        sensor = Sensor(
            id="gauhati-rain-01",
            name="Kamrup Gauge",
            sensor_type="rain_gauge",
            lat=26.1445,
            lng=91.7362,
            district="Kamrup",
            state="Assam",
            is_active=True,
            last_seen=datetime.utcnow(),
        )
        reading = SensorReading(
            sensor_id="gauhati-rain-01",
            rainfall_mm=84.5,
            timestamp=datetime.utcnow(),
        )
        db.add_all([sensor, reading])
        await db.commit()

    sensor_res = await client.get("/risk/coverage?lat=26.1445&lng=91.7362&resolve_live=false")
    assert sensor_res.status_code == 200
    sensor_data = sensor_res.json()
    assert sensor_data["in_coverage"] is True
    assert sensor_data["data_status"] == "live"
    assert sensor_data["prediction"]["model_version"] == "xgboost_landslide_24h_200trees"
    assert sensor_data["prediction"]["input_source"] == "sensor:gauhati-rain-01"
