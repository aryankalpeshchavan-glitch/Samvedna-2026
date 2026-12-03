from datetime import datetime
from typing import Any, Optional

from pydantic import BaseModel, Field


class RiskZoneOut(BaseModel):
    id: str
    risk_score: float = Field(..., ge=0, le=1)
    horizon_hours: int
    top_features: dict[str, Any] = {}
    data_label: str
    computed_at: datetime
    lat: Optional[float] = None
    lng: Optional[float] = None
    confidence: Optional[float] = None
    model_version: Optional[str] = None
    state: Optional[str] = None
    district: Optional[str] = None
    risk_level: Optional[str] = None

    model_config = {"from_attributes": True}


class RiskExplainOut(BaseModel):
    zone_id: str
    risk_score: float
    top_features: dict[str, Any]
    explanation: str
    state: Optional[str] = None
    district: Optional[str] = None
    risk_level: Optional[str] = None


class RiskPredictionRequest(BaseModel):
    lat: float = Field(..., ge=-90, le=90)
    lng: float = Field(..., ge=-180, le=180)
    horizon_hours: Optional[int] = 24
    features: Optional[dict[str, Any]] = None
    resolve_live: bool = False


class RiskPredictionResponse(BaseModel):
    risk_score: float
    risk_level: str
    confidence: float
    drivers: list[str]
    data_status: str = "live"
    model_version: Optional[str] = None
    feature_attributions: Optional[dict[str, float]] = None
    state: Optional[str] = None
    district: Optional[str] = None
    threshold: Optional[float] = None
    early_warning: Optional[bool] = None
    prediction_time: Optional[str] = None
    input_source: Optional[str] = None


class RiskCoverageOut(BaseModel):
    in_coverage: bool
    coverage_region: str = "Northeast India (NER)"
    data_status: str
    message: str
    lat: float
    lng: float
    prediction: Optional[RiskPredictionResponse] = None
    nearest_zone_distance_km: Optional[float] = None
    environmental_inputs: Optional[dict[str, Any]] = None


class CurrentRiskResponse(BaseModel):
    state: str
    district: str
    risk_score: float
    risk_level: str
    prediction_horizon: str
    model_version: str
    threshold: float
    prediction_time: Optional[str] = None
    data_status: str
