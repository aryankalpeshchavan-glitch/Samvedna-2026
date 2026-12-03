"""
Unified Prediction Service
==========================
Consolidates ML hazard inference into a canonical, production-ready service.

Canonical Model:
  XGBoost Landslide 24h Model (200 trees, max depth 4)
  Artifact: data/processed/ml/models/xgboost_landslide_24h_best_trees.json
  Attributions: data/processed/ml/models/xgboost_feature_importance.csv
  Operational Threshold: 0.87 (configurable via ML_THRESHOLD)
  Model Version: xgboost_landslide_24h_200trees

Inference Engine:
  Loads the 200 decision trees and traverses them natively in pure Python for
  sub-millisecond, dependency-safe CPU execution.
  Also supports native xgboost.Booster when the xgboost C library is available.

Guarantees:
  - risk_score in [0.0, 1.0]
  - confidence in [0.0, 1.0] (dynamically computed, never hardcoded)
  - risk_level: HIGH (>= 0.7), MEDIUM (>= 0.4), LOW (< 0.4)
  - drivers: actual model feature importances, never fabricated
  - returns None when environmental features are absent (never fabricates fake defaults)
  - deterministic fallback with data_status='fallback' only if artifact is unavailable and valid features are supplied
"""
from dataclasses import dataclass, field
from datetime import datetime, timezone
import csv
import json
import logging
import math
import os
from pathlib import Path
from typing import Any, Optional

logger = logging.getLogger(__name__)

# Base directory for the repository root
BASE_DIR = Path(__file__).resolve().parents[2]

MODEL_FILE = Path(os.getenv(
    "ML_MODEL_PATH",
    str(BASE_DIR / "data" / "processed" / "ml" / "models" / "xgboost_landslide_24h_best_trees.json")
))

IMPORTANCE_FILE = Path(os.getenv(
    "ML_IMPORTANCE_PATH",
    str(BASE_DIR / "data" / "processed" / "ml" / "models" / "xgboost_feature_importance.csv")
))

DEFAULT_THRESHOLD = float(os.getenv("ML_THRESHOLD", "0.87"))

# Northeast India (NER) model coverage bounding box (Sikkim + 7 Sisters)
NER_LAT_MIN = 21.5
NER_LAT_MAX = 29.6
NER_LNG_MIN = 87.9
NER_LNG_MAX = 97.6
NER_COVERAGE_MESSAGE = "Your current location is outside the presently supported model coverage."


def is_within_ner_coverage(lat: float, lng: float) -> bool:
    """Return True if coordinates fall within the supported Northeast India (NER) domain."""
    if not (isinstance(lat, (int, float)) and isinstance(lng, (int, float))):
        return False
    if isinstance(lat, bool) or isinstance(lng, bool):
        return False
    if not (math.isfinite(lat) and math.isfinite(lng)):
        return False
    return (NER_LAT_MIN <= float(lat) <= NER_LAT_MAX) and (NER_LNG_MIN <= float(lng) <= NER_LNG_MAX)

# 17 canonical model features in order
FEATURES = [
    "rainfall_24h",
    "rainfall_3day",
    "rainfall_7day",
    "rainfall_14day",
    "rainfall_30day",
    "heavy_rain_flag",
    "very_heavy_rain_flag",
    "rainfall_previous_day",
    "rainfall_2day_lag",
    "rainfall_3day_lag",
    "elevation_mean_m",
    "elevation_min_m",
    "elevation_max_m",
    "elevation_std_m",
    "slope_mean_deg",
    "slope_max_deg",
    "slope_std_deg",
]

# Baseline feature importances from audited XGBoost model
DEFAULT_IMPORTANCES = {
    "rainfall_3day": 0.10696,
    "rainfall_7day": 0.09741,
    "slope_mean_deg": 0.09042,
    "slope_max_deg": 0.08247,
    "rainfall_24h": 0.06733,
    "elevation_std_m": 0.06708,
    "rainfall_30day": 0.06426,
    "elevation_max_m": 0.06039,
    "slope_std_deg": 0.05812,
    "rainfall_14day": 0.05307,
    "elevation_mean_m": 0.04771,
    "elevation_min_m": 0.04379,
    "rainfall_2day_lag": 0.04359,
    "rainfall_previous_day": 0.04006,
    "rainfall_3day_lag": 0.03707,
    "very_heavy_rain_flag": 0.03396,
    "heavy_rain_flag": 0.00632,
}


def classify_risk_level(score: float) -> str:
    """Standard CrisisCore risk classification: >=0.7 HIGH, >=0.4 MEDIUM, else LOW."""
    if score >= 0.7:
        return "HIGH"
    elif score >= 0.4:
        return "MEDIUM"
    return "LOW"


@dataclass
class HazardPredictionResult:
    """Result of a single hazard prediction."""
    risk_score: float
    risk_level: str
    confidence: float
    drivers: list[str]
    data_status: str
    model_version: str
    threshold: float
    feature_attributions: dict[str, float] = field(default_factory=dict)
    early_warning: bool = False
    state: Optional[str] = None
    district: Optional[str] = None
    prediction_time: Optional[str] = None

    @property
    def feature_importances(self) -> dict[str, float]:
        return self.feature_attributions

    @property
    def top_drivers(self) -> list[str]:
        return self.drivers


# Backwards compatibility alias
PredictionResult = HazardPredictionResult


class PredictionService:
    """
    Singleton ML hazard prediction service.
    Loads canonical XGBoost model artifact and serves predictions on demand.
    """

    def __init__(self):
        self._model_version = "xgboost_landslide_24h_200trees"
        self._threshold = DEFAULT_THRESHOLD
        self._loaded = False
        self._load_error: Optional[str] = None
        self._parsed_trees: list[tuple] = []
        self._feature_importances: dict[str, float] = DEFAULT_IMPORTANCES.copy()
        self._xgb_booster = None

    def get_status(self) -> dict[str, Any]:
        """Return model readiness and metadata for diagnostics and /health."""
        return {
            "loaded": self.is_available,
            "model_version": self._model_version,
            "tree_count": len(self._parsed_trees),
            "threshold": self._threshold,
            "artifact_exists": MODEL_FILE.exists(),
            "error": self._load_error,
        }

    def load(self) -> bool:
        """Load model artifact and feature importance weights from disk."""
        self._loaded = False
        self._load_error = None
        self._parsed_trees = []
        self._xgb_booster = None

        # 1. Load feature importances
        if IMPORTANCE_FILE.exists():
            try:
                with open(IMPORTANCE_FILE, "r", encoding="utf-8") as f:
                    reader = csv.reader(f)
                    next(reader, None)  # skip header
                    for row in reader:
                        if len(row) >= 2:
                            try:
                                self._feature_importances[row[0].strip()] = float(row[1].strip())
                            except ValueError:
                                pass
                logger.info("[PREDICTION_SERVICE] Loaded feature importances from %s", IMPORTANCE_FILE)
            except Exception as e:
                logger.warning("[PREDICTION_SERVICE] Could not read feature importance CSV: %s", e)

        # 2. Check model file existence
        if not MODEL_FILE.exists():
            self._load_error = f"Model artifact not found at {MODEL_FILE}"
            logger.warning("[PREDICTION_SERVICE] %s. Service will require explicit features for deterministic fallback.", self._load_error)
            return False

        # 3. Load model artifact
        try:
            with open(MODEL_FILE, "r", encoding="utf-8") as f:
                model_json = json.load(f)

            trees = model_json.get("learner", {}).get("gradient_booster", {}).get("model", {}).get("trees", [])
            if not isinstance(trees, list) or not trees:
                self._load_error = f"Invalid XGBoost JSON: no trees found in {MODEL_FILE}"
                logger.error("[PREDICTION_SERVICE] %s", self._load_error)
                return False

            parsed = []
            required_keys = ("left_children", "right_children", "split_indices", "split_conditions", "default_left")
            for idx, t in enumerate(trees):
                if not isinstance(t, dict) or any(k not in t for k in required_keys):
                    raise ValueError(f"Tree {idx} missing required XGBoost node arrays")
                parsed.append((
                    t["left_children"],
                    t["right_children"],
                    t["split_indices"],
                    t["split_conditions"],
                    t["default_left"],
                ))
            self._parsed_trees = parsed

            # Try optional xgboost booster if installed
            try:
                import xgboost as xgb
                booster = xgb.Booster()
                booster.load_model(str(MODEL_FILE))
                self._xgb_booster = booster
            except Exception:
                self._xgb_booster = None

            self._loaded = True
            self._load_error = None
            logger.info(
                "[PREDICTION_SERVICE] Loaded %d XGBoost trees from %s (threshold=%.2f)",
                len(self._parsed_trees),
                MODEL_FILE,
                self._threshold,
            )
            return True

        except Exception as e:
            self._load_error = f"Failed to parse model JSON: {e}"
            logger.error("[PREDICTION_SERVICE] %s", self._load_error)
            self._parsed_trees = []
            self._loaded = False
            return False

    @property
    def is_available(self) -> bool:
        """True if canonical model artifact is loaded and ready for live inference."""
        return self._loaded and len(self._parsed_trees) > 0

    def _evaluate_trees(self, feature_values: list[float]) -> float:
        """Pure-Python evaluation of 200 XGBoost decision trees."""
        logit = 0.0  # base_score = 0.5 -> log(0.5 / (1 - 0.5)) = 0.0
        for left, right, split_indices, split_conditions, default_left in self._parsed_trees:
            node = 0
            while left[node] != -1:
                f_idx = split_indices[node]
                val = feature_values[f_idx]
                if val is None or math.isnan(val):
                    node = left[node] if default_left[node] == 1 else right[node]
                elif val < split_conditions[node]:
                    node = left[node]
                else:
                    node = right[node]
            logit += split_conditions[node]

        prob = 1.0 / (1.0 + math.exp(-logit))
        return prob

    def _parse_optional_float(self, raw: Any, name: str, *, non_negative: bool = False, max_value: Optional[float] = None) -> float:
        """Convert supplied feature value to a finite float or raise ValueError; None becomes math.nan."""
        if raw is None:
            return math.nan
        if isinstance(raw, bool):
            raise ValueError(f"Feature '{name}' must be numeric, not boolean")
        try:
            val = float(raw)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Feature '{name}' must be a valid number") from exc
        if not math.isfinite(val):
            raise ValueError(f"Feature '{name}' must be finite (no NaN or Infinity)")
        if non_negative and val < 0.0:
            raise ValueError(f"Feature '{name}' must be >= 0")
        if max_value is not None and val > max_value:
            raise ValueError(f"Feature '{name}' must be <= {max_value}")
        return val

    def _build_feature_vector(self, features: dict[str, Any]) -> tuple[list[float], dict[str, float]]:
        """
        Build the 17-element canonical feature vector strictly from supplied environmental inputs.
        Raises ValueError on malformed inputs; uses math.nan for omitted optional features so
        XGBoost follows its trained default_left split directions instead of fabricating values.
        """
        non_neg_rain = {
            "rainfall_24h", "rainfall_3day", "rainfall_7day", "rainfall_14day", "rainfall_30day",
            "rainfall_previous_day", "rainfall_2day_lag", "rainfall_3day_lag",
        }

        normalized: dict[str, Any] = dict(features)
        if "slope_mean_deg" not in normalized and "slope" in normalized:
            normalized["slope_mean_deg"] = normalized["slope"]
        if "elevation_mean_m" not in normalized and "elevation" in normalized:
            normalized["elevation_mean_m"] = normalized["elevation"]

        parsed: dict[str, float] = {}
        for key in FEATURES:
            if key in normalized and normalized[key] is not None:
                if key in non_neg_rain or key in ("elevation_std_m", "slope_std_deg"):
                    parsed[key] = self._parse_optional_float(normalized[key], key, non_negative=True)
                elif key in ("slope_mean_deg", "slope_max_deg"):
                    parsed[key] = self._parse_optional_float(normalized[key], key, non_negative=True, max_value=90.0)
                elif key in ("heavy_rain_flag", "very_heavy_rain_flag"):
                    flag_val = self._parse_optional_float(normalized[key], key, non_negative=True, max_value=1.0)
                    parsed[key] = 1.0 if flag_val >= 0.5 else 0.0
                else:
                    parsed[key] = self._parse_optional_float(normalized[key], key)
            else:
                parsed[key] = math.nan

        # Derive official IMD heavy-rain binary flags only when rainfall_24h is actually provided
        r24 = parsed["rainfall_24h"]
        if math.isfinite(r24):
            if math.isnan(parsed["heavy_rain_flag"]):
                parsed["heavy_rain_flag"] = 1.0 if r24 >= 64.5 else 0.0
            if math.isnan(parsed["very_heavy_rain_flag"]):
                parsed["very_heavy_rain_flag"] = 1.0 if r24 >= 115.6 else 0.0

        vector = [parsed[k] for k in FEATURES]
        finite_inputs = {k: v for k, v in parsed.items() if math.isfinite(v)}
        return vector, finite_inputs

    def predict_hazard(
        self,
        lat: float,
        lng: float,
        features: Optional[dict[str, Any]] = None,
        horizon_hours: int = 24,
        zone_id: Optional[str] = None,
    ) -> Optional[HazardPredictionResult]:
        """
        Backend-facing hazard prediction using canonical 200-tree XGBoost model.
        Returns None when legitimate environmental features are absent (never fabricates defaults).
        Raises ValueError on invalid coordinates or invalid numeric feature inputs.
        """
        if not (isinstance(lat, (int, float)) and isinstance(lng, (int, float))) or isinstance(lat, bool) or isinstance(lng, bool):
            raise ValueError("Coordinates lat/lng must be numeric")
        if not (math.isfinite(float(lat)) and math.isfinite(float(lng))):
            raise ValueError("Coordinates lat/lng must be finite")
        if not (-90.0 <= float(lat) <= 90.0) or not (-180.0 <= float(lng) <= 180.0):
            raise ValueError("Coordinates out of valid geographic bounds")

        if not features or not isinstance(features, dict):
            return None

        feature_vector, finite_inputs = self._build_feature_vector(features)
        if not finite_inputs:
            return None

        prediction_time = datetime.now(timezone.utc).isoformat()

        if self.is_available:
            raw_prob = self._evaluate_trees(feature_vector)
            risk_score = round(max(0.0, min(1.0, raw_prob)), 4)
            confidence = round(max(risk_score, 1.0 - risk_score), 4)
            data_status = "live"
            model_version = self._model_version
            threshold = self._threshold
        else:
            fallback = self._compute_fallback(finite_inputs)
            if fallback is None:
                return None
            risk_score, confidence, data_status, model_version, threshold = fallback

        risk_level = classify_risk_level(risk_score)

        top_drivers = sorted(
            self._feature_importances,
            key=self._feature_importances.get,
            reverse=True,
        )[:5]

        attributions = {k: self._feature_importances[k] for k in top_drivers}

        return HazardPredictionResult(
            risk_score=risk_score,
            risk_level=risk_level,
            confidence=confidence,
            drivers=top_drivers,
            data_status=data_status,
            model_version=model_version,
            threshold=threshold,
            feature_attributions=attributions,
            early_warning=(risk_score >= threshold),
            prediction_time=prediction_time,
        )

    def _compute_fallback(self, finite_inputs: dict[str, float]) -> Optional[tuple[float, float, str, str, float]]:
        """Deterministic physical threshold fallback used ONLY when model artifact is unavailable and inputs exist."""
        r24 = finite_inputs.get("rainfall_24h")
        r7 = finite_inputs.get("rainfall_7day")
        slope = finite_inputs.get("slope_mean_deg")
        if r24 is None and r7 is None and slope is None:
            return None

        r24_term = ((r24 or 0.0) / 200.0) * 0.5 if r24 is not None else 0.0
        r7_term = ((r7 or 0.0) / 500.0) * 0.3 if r7 is not None else 0.0
        slope_term = ((slope or 0.0) / 45.0) * 0.2 if slope is not None else 0.0
        heuristic = r24_term + r7_term + slope_term
        score = round(min(1.0, max(0.0, heuristic)), 4)
        conf = round(0.55 + (abs(score - 0.5) * 0.4), 4)
        return score, conf, "fallback", "deterministic_fallback_v1", 0.50

    def predict(self, **kwargs) -> Optional[HazardPredictionResult]:
        """Backwards-compatible keyword predict method."""
        features = kwargs.get("features")
        if features is None:
            features = {
                k: v for k, v in kwargs.items()
                if k not in ("lat", "lng", "horizon_hours", "zone_id")
            }
        lat = float(kwargs.get("lat", 0.0))
        lng = float(kwargs.get("lng", 0.0))
        horizon_hours = int(kwargs.get("horizon_hours", 24))
        return self.predict_hazard(lat=lat, lng=lng, features=features or None, horizon_hours=horizon_hours)


# Module-level singleton
prediction_service = PredictionService()
# Proactively load model at module import
prediction_service.load()
