import React, { useEffect, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import { MONITORING_POINTS, NE_CENTER, NORTHEAST_STATES } from '../../data/northeastGeoData';
import { MOCK_SAFE_ROUTE } from '../../data/mockStoryData';
import { MapLayerMode, MapViewStyle, NeStateInfo, MonitoringPoint } from '../../types/map';
import { CitizenMapReport, IncidentCategory, SeverityLevel } from '../../types/emergency';
import { RainCanvasOverlay } from './RainCanvasOverlay';
import { Loader2, AlertOctagon, ShieldAlert } from 'lucide-react';
import { RiskZoneOut, classifyRiskLevel, IncidentOut, AuthStatus } from '../../types/api';

interface NeMap3DProps {
  authStatus?: AuthStatus;
  mapViewStyle?: MapViewStyle;
  layerMode: MapLayerMode;
  selectedState: NeStateInfo | null;
  selectedStation: MonitoringPoint | null;
  selectedCitizenReport: CitizenMapReport | null;
  selectedRiskZone?: RiskZoneOut | null;
  riskZones?: RiskZoneOut[];
  isRiskLoading?: boolean;
  riskError?: string | null;
  onRetryRisk?: () => void;
  incidents?: IncidentOut[];
  isIncidentsLoading?: boolean;
  incidentError?: string | null;
  onRetryIncidents?: () => void;
  showSafeRoute: boolean;
  userLocation: [number, number] | null; // [lng, lat]
  focusLocation?: { lng: number; lat: number; zoom?: number; seq: number } | null;
  resetViewSeq?: number;
  onSelectState: (state: NeStateInfo | null) => void;
  onSelectStation: (station: MonitoringPoint | null) => void;
  onSelectCitizenReport: (report: CitizenMapReport | null) => void;
  onSelectRiskZone?: (zone: RiskZoneOut | null) => void;
  onHoverState: (stateName: string | null) => void;
}

const INTERACTIVE_POINT_LAYERS = [
  'risk-clusters',
  'risk-unclustered-point',
  'incident-clusters',
  'incident-unclustered-point',
  'monitoring-points-layer',
];

function mapIncidentOutToCitizenReport(inc: IncidentOut): CitizenMapReport {
  const catMap: Record<string, IncidentCategory> = {
    landslide: 'LANDSLIDE',
    flood: 'FLOOD',
    fire: 'FIRE',
    earthquake: 'OTHER',
    other: 'OTHER',
  };
  const sevMap: Record<number, SeverityLevel> = {
    1: 'LOW',
    2: 'WATCH',
    3: 'MEDIUM',
    4: 'HIGH',
    5: 'CRITICAL',
  };
  const verifiedStatus: 'VERIFIED' | 'UNVERIFIED' | 'INVESTIGATING' =
    inc.status === 'verified'
      ? 'VERIFIED'
      : inc.status === 'assigned'
      ? 'INVESTIGATING'
      : 'UNVERIFIED';

  return {
    id: inc.id,
    category: catMap[inc.type] || 'OTHER',
    title: `${inc.type.toUpperCase()} Report (#${inc.id.slice(0, 8)}) [${inc.status.toUpperCase()}]`,
    locationName: `Lat ${inc.lat.toFixed(3)}, Lng ${inc.lng.toFixed(3)} • ${inc.data_label}`,
    lat: inc.lat,
    lng: inc.lng,
    severity: sevMap[inc.severity] || 'MEDIUM',
    reportedTimeAgo: new Date(inc.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    verifiedStatus,
    description: inc.description || `Live ${inc.type} incident reported in system. Status: ${inc.status}.`,
    imageUrl: inc.photo_url || undefined,
  };
}

function computeStateRiskLevel(state: NeStateInfo, zones: RiskZoneOut[]): 'LOW' | 'MEDIUM' | 'HIGH' {
  if (!zones || zones.length === 0) return 'LOW';
  const matching = zones.filter((z) => {
    if (z.state && z.state.toLowerCase() === state.id.toLowerCase()) return true;
    if (z.lat != null && z.lng != null) {
      const dist = Math.hypot(z.lat - state.center[0], z.lng - state.center[1]);
      return dist < 1.5;
    }
    return false;
  });
  if (matching.length === 0) return 'LOW';
  const maxScore = Math.max(...matching.map((z) => z.risk_score));
  return classifyRiskLevel(maxScore);
}

function getNeStatesGeoJsonWithLiveRisk(zones: RiskZoneOut[] = []) {
  return {
    type: 'FeatureCollection',
    features: NORTHEAST_STATES.map((state) => ({
      type: 'Feature',
      id: state.id,
      properties: {
        id: state.id,
        name: state.name,
        code: state.code,
        riskLevel: computeStateRiskLevel(state, zones),
        rainfall24h: state.avgRainfall24h,
        soilMoisture: state.avgSoilMoisture,
      },
      geometry: {
        type: 'Polygon',
        coordinates: [state.polygonCoords],
      },
    })),
  };
}

function getRiskZonesGeoJson(zones: RiskZoneOut[] = []) {
  return {
    type: 'FeatureCollection',
    features: (zones || [])
      .filter((z) => typeof z.lat === 'number' && typeof z.lng === 'number' && Number.isFinite(z.lat) && Number.isFinite(z.lng))
      .map((zone) => {
        const riskLevel = classifyRiskLevel(zone.risk_score);
        return {
          type: 'Feature',
          properties: {
            id: zone.id,
            risk_score: zone.risk_score,
            risk_level: riskLevel,
            horizon_hours: zone.horizon_hours,
            data_status: zone.data_status || zone.data_label || 'live',
            state: zone.state || '',
            pct_label: `${(zone.risk_score * 100).toFixed(0)}%`,
          },
          geometry: {
            type: 'Point',
            coordinates: [zone.lng as number, zone.lat as number],
          },
        };
      }),
  };
}

function getIncidentsGeoJson(incidents: IncidentOut[] = []) {
  return {
    type: 'FeatureCollection',
    features: (incidents || [])
      .filter((inc) => typeof inc.lat === 'number' && typeof inc.lng === 'number' && Number.isFinite(inc.lat) && Number.isFinite(inc.lng))
      .map((inc) => ({
        type: 'Feature',
        properties: {
          id: inc.id,
          type: inc.type,
          status: inc.status,
          severity: inc.severity,
          data_label: inc.data_label,
          created_at: inc.created_at,
        },
        geometry: {
          type: 'Point',
          coordinates: [inc.lng, inc.lat],
        },
      })),
  };
}

function getMonitoringStationsGeoJson() {
  return {
    type: 'FeatureCollection',
    features: MONITORING_POINTS.map((station) => ({
      type: 'Feature',
      properties: {
        id: station.id,
        name: station.name,
        riskLevel: station.riskLevel,
        rainfall24hMm: station.rainfall24hMm,
        soilMoisturePct: station.soilMoisturePct,
        slopeAngleDeg: station.slopeAngleDeg,
      },
      geometry: {
        type: 'Point',
        coordinates: [station.lng, station.lat],
      },
    })),
  };
}

function buildTextBadgeImageData(text: string): ImageData | null {
  if (typeof document === 'undefined') return null;
  const size = 48;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.clearRect(0, 0, size, size);
  ctx.fillStyle = '#FAF9F3';
  ctx.font = 'bold 18px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, size / 2, size / 2 + 1);
  return ctx.getImageData(0, 0, size, size);
}

function buildDiamondPinImageData(fillHex: string): ImageData | null {
  if (typeof document === 'undefined') return null;
  const size = 36;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.clearRect(0, 0, size, size);
  ctx.save();
  ctx.translate(size / 2, size / 2);
  ctx.rotate(Math.PI / 4);
  ctx.fillStyle = fillHex;
  ctx.strokeStyle = '#FAF9F3';
  ctx.lineWidth = 3;
  const box = 16;
  ctx.beginPath();
  ctx.roundRect(-box / 2, -box / 2, box, box, 3);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
  return ctx.getImageData(0, 0, size, size);
}

const SATELLITE_HYBRID_MAP_STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {
    'satellite-base': {
      type: 'raster',
      tiles: [
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      ],
      tileSize: 256,
      maxzoom: 19,
      attribution: 'Tiles &copy; Esri',
    },
    'hybrid-transportation': {
      type: 'raster',
      tiles: [
        'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
        'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
      ],
      tileSize: 256,
      maxzoom: 19,
    },
    'hybrid-labels': {
      type: 'raster',
      tiles: [
        'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
        'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
      ],
      tileSize: 256,
      maxzoom: 19,
    },
  },
  layers: [
    {
      id: 'satellite-base-layer',
      type: 'raster',
      source: 'satellite-base',
      minzoom: 0,
      maxzoom: 22,
    },
  ],
};

const WARM_TERRAIN_MAP_STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {
    'carto-light': {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      attribution: '&copy; OpenStreetMap contributors',
    },
    'terrain-dem': {
      type: 'raster-dem',
      tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
      tileSize: 256,
      encoding: 'terrarium',
      maxzoom: 14,
    },
  },
  layers: [
    {
      id: 'carto-light-layer',
      type: 'raster',
      source: 'carto-light',
      minzoom: 0,
      maxzoom: 22,
    },
    {
      id: 'hills',
      type: 'hillshade',
      source: 'terrain-dem',
      paint: {
        'hillshade-exaggeration': 0.7,
        'hillshade-shadow-color': '#71856B',
        'hillshade-highlight-color': '#FAF9F3',
        'hillshade-accent-color': '#A87C58',
      },
    },
  ],
  terrain: {
    source: 'terrain-dem',
    exaggeration: 2.2,
  },
};

function ensureIncidentIcons(map: maplibregl.Map) {
  const palette: Record<string, string> = {
    'incident-pin-verified': '#23483A',
    'incident-pin-assigned': '#1F4E5B',
    'incident-pin-resolved': '#2E6F40',
    'incident-pin-rejected': '#536A72',
    'incident-pin-reported': '#8E2F2B',
  };
  Object.entries(palette).forEach(([id, hex]) => {
    if (!map.hasImage(id)) {
      const img = buildDiamondPinImageData(hex);
      if (img) map.addImage(id, img);
    }
  });
}

function setupMapSourcesAndLayers(
  map: maplibregl.Map,
  styleType: MapViewStyle,
  showSafeRoute: boolean,
  layerMode: MapLayerMode,
  riskZones: RiskZoneOut[] = [],
  incidents: IncidentOut[] = []
) {
  ensureIncidentIcons(map);

  if (!map.getSource('ne-states-source')) {
    map.addSource('ne-states-source', {
      type: 'geojson',
      /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
      data: getNeStatesGeoJsonWithLiveRisk(riskZones) as any,
      promoteId: 'id',
    });
  }

  if (!map.getSource('safe-route-source')) {
    map.addSource('safe-route-source', {
      type: 'geojson',
      /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
      data: MOCK_SAFE_ROUTE as any,
    });
  }

  if (!map.getSource('risk-zones-source')) {
    map.addSource('risk-zones-source', {
      type: 'geojson',
      /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
      data: getRiskZonesGeoJson(riskZones) as any,
      cluster: true,
      clusterMaxZoom: 12,
      clusterRadius: 48,
    });
  }

  if (!map.getSource('incidents-source')) {
    map.addSource('incidents-source', {
      type: 'geojson',
      /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
      data: getIncidentsGeoJson(incidents) as any,
      cluster: true,
      clusterMaxZoom: 12,
      clusterRadius: 44,
    });
  }

  if (!map.getSource('monitoring-stations-source')) {
    map.addSource('monitoring-stations-source', {
      type: 'geojson',
      /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
      data: getMonitoringStationsGeoJson() as any,
    });
  }

  // Layer 1: State polygons (subtle fills so base map and point layers remain crisp)
  if (!map.getLayer('ne-states-fill')) {
    const fillPaint: maplibregl.FillLayerSpecification['paint'] =
      layerMode === 'rainfall'
        ? {
            'fill-color': '#536A72',
            'fill-opacity': [
              'case',
              ['boolean', ['feature-state', 'hover'], false],
              0.3,
              0.16,
            ],
          }
        : {
            'fill-color': [
              'case',
              ['boolean', ['feature-state', 'hover'], false],
              '#23483A',
              ['==', ['get', 'riskLevel'], 'HIGH'], '#C6533C',
              ['==', ['get', 'riskLevel'], 'MEDIUM'], '#D88A32',
              '#23483A',
            ],
            'fill-opacity': [
              'case',
              ['boolean', ['feature-state', 'hover'], false],
              styleType === 'terrain' ? 0.34 : 0.24,
              styleType === 'terrain' ? 0.16 : 0.1,
            ],
          };

    if (styleType === 'terrain' && map.getLayer('hills')) {
      map.addLayer(
        {
          id: 'ne-states-fill',
          type: 'fill',
          source: 'ne-states-source',
          paint: fillPaint,
        },
        'hills'
      );
    } else {
      map.addLayer({
        id: 'ne-states-fill',
        type: 'fill',
        source: 'ne-states-source',
        paint: fillPaint,
      });
    }
  }

  // Layer 2: Crisp State Boundary Outlines
  if (!map.getLayer('ne-states-line')) {
    map.addLayer({
      id: 'ne-states-line',
      type: 'line',
      source: 'ne-states-source',
      paint: {
        'line-color':
          styleType === 'satellite'
            ? [
                'case',
                ['==', ['get', 'riskLevel'], 'HIGH'], '#FF8A65',
                ['==', ['get', 'riskLevel'], 'MEDIUM'], '#FFD54F',
                '#A5D6A7',
              ]
            : '#202622',
        'line-width': styleType === 'satellite' ? 1.5 : 1.7,
        'line-opacity': 0.85,
      },
    });
  }

  // Optional 3D Terrain DEM setup
  if (styleType === 'terrain' && map.getSource('terrain-dem')) {
    map.setTerrain({
      source: 'terrain-dem',
      exaggeration: 2.2,
    });
  }

  if (styleType === 'satellite') {
    if (!map.getLayer('hybrid-transportation-layer') && map.getSource('hybrid-transportation')) {
      map.addLayer({
        id: 'hybrid-transportation-layer',
        type: 'raster',
        source: 'hybrid-transportation',
        minzoom: 0,
        maxzoom: 22,
        paint: { 'raster-opacity': 0.82 },
      });
    }
    if (!map.getLayer('hybrid-labels-layer') && map.getSource('hybrid-labels')) {
      map.addLayer({
        id: 'hybrid-labels-layer',
        type: 'raster',
        source: 'hybrid-labels',
        minzoom: 0,
        maxzoom: 22,
        paint: { 'raster-opacity': 0.9 },
      });
    }
  }

  // Safe Evacuation Route Overlay
  if (!map.getLayer('safe-route-line')) {
    map.addLayer({
      id: 'safe-route-line',
      type: 'line',
      source: 'safe-route-source',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': styleType === 'satellite' ? '#00FF66' : '#23483A',
        'line-width': 4,
        'line-dasharray': [2, 1],
        'line-opacity': showSafeRoute ? 0.95 : 0,
      },
    });
  }

  // Reference Monitoring Stations (subtle teal rings rendered cleanly above state polygons)
  if (!map.getLayer('monitoring-points-layer')) {
    map.addLayer({
      id: 'monitoring-points-layer',
      type: 'circle',
      source: 'monitoring-stations-source',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, 5, 10, 8],
        'circle-color': [
          'case',
          ['==', ['get', 'riskLevel'], 'HIGH'], '#B85D3B',
          ['==', ['get', 'riskLevel'], 'WATCH'], '#C98A2E',
          '#1F4E5B',
        ],
        'circle-stroke-color': '#FAF9F3',
        'circle-stroke-width': 2,
        'circle-opacity': 0.92,
      },
    });
  }

  // Clustered ML Risk Zones
  if (!map.getLayer('risk-clusters')) {
    map.addLayer({
      id: 'risk-clusters',
      type: 'circle',
      source: 'risk-zones-source',
      filter: ['has', 'point_count'],
      paint: {
        'circle-color': [
          'step',
          ['get', 'point_count'],
          '#D88A32',
          8, '#C6533C',
          20, '#8E2F2B',
        ],
        'circle-radius': ['step', ['get', 'point_count'], 15, 8, 19, 20, 23],
        'circle-stroke-width': 2.5,
        'circle-stroke-color': '#FAF9F3',
        'circle-opacity': 0.94,
      },
    });
  }

  if (!map.getLayer('risk-cluster-count')) {
    map.addLayer({
      id: 'risk-cluster-count',
      type: 'symbol',
      source: 'risk-zones-source',
      filter: ['has', 'point_count'],
      layout: {
        'icon-image': ['concat', 'cluster-badge-', ['get', 'point_count_abbreviated']],
        'icon-size': 0.72,
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
      },
    });
  }

  if (!map.getLayer('risk-unclustered-point')) {
    map.addLayer({
      id: 'risk-unclustered-point',
      type: 'circle',
      source: 'risk-zones-source',
      filter: ['!', ['has', 'point_count']],
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, 6.5, 10, 9.5],
        'circle-color': [
          'case',
          ['==', ['get', 'risk_level'], 'HIGH'], '#C6533C',
          ['==', ['get', 'risk_level'], 'MEDIUM'], '#D88A32',
          '#23483A',
        ],
        'circle-stroke-width': 2,
        'circle-stroke-color': '#FAF9F3',
        'circle-opacity': 0.95,
      },
    });
  }

  // Clustered Incidents (Distinct diamond markers + crimson-slate clusters)
  if (!map.getLayer('incident-clusters')) {
    map.addLayer({
      id: 'incident-clusters',
      type: 'circle',
      source: 'incidents-source',
      filter: ['has', 'point_count'],
      paint: {
        'circle-color': '#8E2F2B',
        'circle-radius': ['step', ['get', 'point_count'], 14, 10, 18],
        'circle-stroke-width': 2.5,
        'circle-stroke-color': '#F4F1E8',
        'circle-opacity': 0.95,
      },
    });
  }

  if (!map.getLayer('incident-cluster-count')) {
    map.addLayer({
      id: 'incident-cluster-count',
      type: 'symbol',
      source: 'incidents-source',
      filter: ['has', 'point_count'],
      layout: {
        'icon-image': ['concat', 'cluster-badge-', ['get', 'point_count_abbreviated']],
        'icon-size': 0.68,
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
      },
    });
  }

  if (!map.getLayer('incident-unclustered-point')) {
    map.addLayer({
      id: 'incident-unclustered-point',
      type: 'symbol',
      source: 'incidents-source',
      filter: ['!', ['has', 'point_count']],
      layout: {
        'icon-image': [
          'match',
          ['get', 'status'],
          'verified', 'incident-pin-verified',
          'assigned', 'incident-pin-assigned',
          'resolved', 'incident-pin-resolved',
          'rejected', 'incident-pin-rejected',
          'incident-pin-reported',
        ],
        'icon-size': ['interpolate', ['linear'], ['zoom'], 5, 0.72, 10, 0.95],
        'icon-allow-overlap': true,
      },
    });
  }
}

export const NeMap3D: React.FC<NeMap3DProps> = ({
  authStatus,
  mapViewStyle = 'satellite',
  layerMode,
  selectedState,
  selectedStation,
  selectedRiskZone,
  riskZones = [],
  isRiskLoading = false,
  riskError = null,
  onRetryRisk,
  incidents = [],
  isIncidentsLoading = false,
  incidentError = null,
  onRetryIncidents,
  showSafeRoute,
  userLocation,
  focusLocation,
  resetViewSeq = 0,
  onSelectState,
  onSelectStation,
  onSelectCitizenReport,
  onSelectRiskZone,
  onHoverState,
}) => {
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const popupRef = useRef<maplibregl.Popup | null>(null);
  const userMarkerRef = useRef<maplibregl.Marker | null>(null);
  const hoveredIdRef = useRef<string | number | null>(null);
  const [isMapLoading, setIsMapLoading] = useState(true);
  const [mapInitError, setMapInitError] = useState<string | null>(null);
  const [tileWarning, setTileWarning] = useState(false);

  const currentAppliedStyleRef = useRef<MapViewStyle>(mapViewStyle);
  const mapViewStyleRef = useRef<MapViewStyle>(mapViewStyle);
  const layerModeRef = useRef<MapLayerMode>(layerMode);
  const showSafeRouteRef = useRef<boolean>(showSafeRoute);
  const riskZonesRef = useRef<RiskZoneOut[]>(riskZones);
  const incidentsRef = useRef<IncidentOut[]>(incidents);

  const onSelectStateRef = useRef(onSelectState);
  const onSelectStationRef = useRef(onSelectStation);
  const onSelectCitizenReportRef = useRef(onSelectCitizenReport);
  const onSelectRiskZoneRef = useRef(onSelectRiskZone);
  const onHoverStateRef = useRef(onHoverState);

  useEffect(() => {
    mapViewStyleRef.current = mapViewStyle;
    layerModeRef.current = layerMode;
    showSafeRouteRef.current = showSafeRoute;
    riskZonesRef.current = riskZones;
    incidentsRef.current = incidents;
    onSelectStateRef.current = onSelectState;
    onSelectStationRef.current = onSelectStation;
    onSelectCitizenReportRef.current = onSelectCitizenReport;
    onSelectRiskZoneRef.current = onSelectRiskZone;
    onHoverStateRef.current = onHoverState;
  });

  // Helper to wire MapLibre layer event handlers cleanly (survives style reloads cleanly too)
  const attachLayerInteractions = (map: maplibregl.Map) => {
    const popup =
      popupRef.current ||
      new maplibregl.Popup({
        closeButton: false,
        closeOnClick: false,
        offset: 12,
        className: 'samvedna-map-popup',
      });
    popupRef.current = popup;

    const showHoverPopup = (lngLat: [number, number], html: string) => {
      map.getCanvas().style.cursor = 'pointer';
      popup.setLngLat(lngLat).setHTML(html).addTo(map);
    };

    const hideHoverPopup = () => {
      map.getCanvas().style.cursor = '';
      popup.remove();
    };

    // States Hover
    map.on('mousemove', 'ne-states-fill', (e) => {
      const topHits = map.queryRenderedFeatures(e.point, { layers: INTERACTIVE_POINT_LAYERS.filter((id) => Boolean(map.getLayer(id))) });
      if (topHits.length > 0) return;

      if (e.features && e.features.length > 0) {
        map.getCanvas().style.cursor = 'pointer';
        const feature = e.features[0];
        onHoverStateRef.current(feature.properties?.name || null);
        if (hoveredIdRef.current !== null) {
          map.setFeatureState({ source: 'ne-states-source', id: hoveredIdRef.current }, { hover: false });
        }
        hoveredIdRef.current = feature.id as string | number;
        map.setFeatureState({ source: 'ne-states-source', id: hoveredIdRef.current }, { hover: true });
      }
    });

    map.on('mouseleave', 'ne-states-fill', () => {
      map.getCanvas().style.cursor = '';
      onHoverStateRef.current(null);
      if (hoveredIdRef.current !== null) {
        map.setFeatureState({ source: 'ne-states-source', id: hoveredIdRef.current }, { hover: false });
      }
      hoveredIdRef.current = null;
    });

    map.on('click', 'ne-states-fill', (e) => {
      const topHits = map.queryRenderedFeatures(e.point, { layers: INTERACTIVE_POINT_LAYERS.filter((id) => Boolean(map.getLayer(id))) });
      if (topHits.length > 0) return;

      if (e.features && e.features.length > 0) {
        const stateId = e.features[0].properties?.id;
        const foundState = NORTHEAST_STATES.find((s) => s.id === stateId);
        if (foundState) {
          onSelectStateRef.current(foundState);
          onSelectStationRef.current(null);
          onSelectCitizenReportRef.current(null);
          onSelectRiskZoneRef.current?.(null);
          map.flyTo({
            center: [foundState.center[1], foundState.center[0]],
            zoom: 7.5,
            pitch: mapViewStyleRef.current === 'terrain' ? 48 : 0,
            bearing: mapViewStyleRef.current === 'terrain' ? -14 : 0,
            duration: 1100,
          });
        }
      }
    });

    // Cluster clicks (Risk Zones + Incidents)
    const bindClusterClick = (layerId: string, sourceId: string) => {
      map.on('click', layerId, async (e) => {
        const features = map.queryRenderedFeatures(e.point, { layers: [layerId] });
        if (!features.length) return;
        const clusterId = features[0].properties?.cluster_id;
        const coords = (features[0].geometry as any)?.coordinates as [number, number] | undefined;
        const source = map.getSource(sourceId) as maplibregl.GeoJSONSource | undefined;
        if (source && clusterId != null && coords) {
          try {
            const zoom = await source.getClusterExpansionZoom(clusterId);
            map.easeTo({ center: coords, zoom: Math.min(15, zoom + 0.4), duration: 500 });
          } catch {
            map.easeTo({ center: coords, zoom: map.getZoom() + 2, duration: 500 });
          }
        }
      });
      map.on('mouseenter', layerId, () => {
        map.getCanvas().style.cursor = 'pointer';
      });
      map.on('mouseleave', layerId, hideHoverPopup);
    };

    bindClusterClick('risk-clusters', 'risk-zones-source');
    bindClusterClick('incident-clusters', 'incidents-source');

    // Risk Zone Point Interactions
    map.on('mouseenter', 'risk-unclustered-point', (e) => {
      const f = e.features?.[0];
      const coords = (f?.geometry as any)?.coordinates as [number, number] | undefined;
      if (!f || !coords) return;
      const lvl = f.properties?.risk_level || 'LOW';
      const pct = f.properties?.pct_label || '';
      const status = String(f.properties?.data_status || 'live').toUpperCase();
      showHoverPopup(
        coords,
        `<div style="font-family:ui-monospace,monospace;font-size:11px;color:#202622;"><strong>ML Risk: ${lvl} (${pct})</strong><div style="color:#536A72;font-size:10px;">Status: ${status}</div></div>`
      );
    });
    map.on('mouseleave', 'risk-unclustered-point', hideHoverPopup);
    map.on('click', 'risk-unclustered-point', (e) => {
      const zoneId = e.features?.[0]?.properties?.id;
      const zone = riskZonesRef.current.find((z) => z.id === zoneId);
      if (zone) {
        onSelectRiskZoneRef.current?.(zone);
        onSelectStateRef.current(null);
        onSelectStationRef.current(null);
        onSelectCitizenReportRef.current(null);
      }
    });

    // Incident Point Interactions
    map.on('mouseenter', 'incident-unclustered-point', (e) => {
      const f = e.features?.[0];
      const coords = (f?.geometry as any)?.coordinates as [number, number] | undefined;
      if (!f || !coords) return;
      const t = String(f.properties?.type || 'incident').toUpperCase();
      const st = String(f.properties?.status || 'reported').toUpperCase();
      showHoverPopup(
        coords,
        `<div style="font-family:ui-monospace,monospace;font-size:11px;color:#202622;"><strong>${t} INCIDENT</strong><div style="color:#8E2F2B;font-size:10px;">Status: ${st}</div></div>`
      );
    });
    map.on('mouseleave', 'incident-unclustered-point', hideHoverPopup);
    map.on('click', 'incident-unclustered-point', (e) => {
      const incId = e.features?.[0]?.properties?.id;
      const inc = incidentsRef.current.find((i) => i.id === incId);
      if (inc) {
        onSelectCitizenReportRef.current(mapIncidentOutToCitizenReport(inc));
        onSelectStateRef.current(null);
        onSelectStationRef.current(null);
        onSelectRiskZoneRef.current?.(null);
      }
    });

    // Reference Monitoring Station Interactions
    map.on('mouseenter', 'monitoring-points-layer', (e) => {
      const f = e.features?.[0];
      const coords = (f?.geometry as any)?.coordinates as [number, number] | undefined;
      if (!f || !coords) return;
      showHoverPopup(
        coords,
        `<div style="font-family:ui-monospace,monospace;font-size:11px;color:#202622;"><strong>Station ${f.properties?.id}: ${f.properties?.name}</strong><div style="color:#536A72;font-size:10px;">Rain 24h: ${f.properties?.rainfall24hMm}mm</div></div>`
      );
    });
    map.on('mouseleave', 'monitoring-points-layer', hideHoverPopup);
    map.on('click', 'monitoring-points-layer', (e) => {
      const stId = e.features?.[0]?.properties?.id;
      const station = MONITORING_POINTS.find((s) => s.id === stId);
      if (station) {
        onSelectStationRef.current(station);
        onSelectStateRef.current(null);
        onSelectCitizenReportRef.current(null);
        onSelectRiskZoneRef.current?.(null);
      }
    });
  };

  // 1. Initialize MapLibre ONCE on mount
  useEffect(() => {
    if (!mapContainerRef.current) return;

    const initialStyle = mapViewStyle === 'satellite' ? SATELLITE_HYBRID_MAP_STYLE : WARM_TERRAIN_MAP_STYLE;
    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map({
        container: mapContainerRef.current,
        style: initialStyle,
        center: NE_CENTER,
        zoom: 5.8,
        pitch: mapViewStyle === 'terrain' ? 48 : 0,
        maxPitch: mapViewStyle === 'terrain' ? 80 : 0,
        bearing: mapViewStyle === 'terrain' ? -14 : 0,
        minZoom: 4.5,
        maxZoom: 18,
        fadeDuration: 0,
        maxTileCacheSize: 120,
        renderWorldCopies: false,
        maxBounds: [
          [68.0, 6.0],
          [100.0, 37.0],
        ],
        attributionControl: false,
      });
    } catch (err: any) {
      console.error('MapLibre WebGL initialization failed:', err);
      setMapInitError('Interactive WebGL map could not initialize on this browser context.');
      setIsMapLoading(false);
      return;
    }

    mapRef.current = map;

    const loadingTimeout = setTimeout(() => {
      setIsMapLoading(false);
      if (mapRef.current) {
        mapRef.current.resize();
      }
    }, 2500);

    const handleResize = () => {
      mapRef.current?.resize();
    };
    window.addEventListener('resize', handleResize);

    map.on('styleimagemissing', (e) => {
      const id = e.id;
      if (id.startsWith('cluster-badge-')) {
        const countLabel = id.replace('cluster-badge-', '');
        const img = buildTextBadgeImageData(countLabel);
        if (img && !map.hasImage(id)) {
          map.addImage(id, img);
        }
      } else if (id.startsWith('incident-pin-')) {
        ensureIncidentIcons(map);
      }
    });

    map.on('error', (e) => {
      console.warn('MapLibre warning/tile error:', e?.error?.message || e);
      setIsMapLoading(false);
      if (String(e?.error?.message || '').toLowerCase().includes('tile')) {
        setTileWarning(true);
      }
    });

    map.on('load', () => {
      clearTimeout(loadingTimeout);
      setIsMapLoading(false);
      setTileWarning(false);
      try {
        setupMapSourcesAndLayers(
          map,
          mapViewStyleRef.current,
          showSafeRouteRef.current,
          layerModeRef.current,
          riskZonesRef.current,
          incidentsRef.current
        );
        attachLayerInteractions(map);
      } catch (err) {
        console.error('Failed to setup map layers on load:', err);
      }
    });

    return () => {
      clearTimeout(loadingTimeout);
      window.removeEventListener('resize', handleResize);
      popupRef.current?.remove();
      userMarkerRef.current?.remove();
      map.remove();
    };
    // Mount once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 2. Switch Satellite / Terrain cleanly without getting blocked by transient isStyleLoaded() state
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (currentAppliedStyleRef.current === mapViewStyle) return;
    currentAppliedStyleRef.current = mapViewStyle;

    const currentCenter = map.getCenter();
    const currentZoom = map.getZoom();

    if (mapViewStyle === 'satellite') {
      map.setStyle(SATELLITE_HYBRID_MAP_STYLE);
      map.setMaxPitch(0);
      map.setPitch(0);
      map.setBearing(0);
    } else {
      map.setStyle(WARM_TERRAIN_MAP_STYLE);
      map.setMaxPitch(80);
      map.setPitch(48);
      map.setBearing(-14);
    }

    map.once('style.load', () => {
      map.jumpTo({ center: currentCenter, zoom: currentZoom });
      try {
        setupMapSourcesAndLayers(
          map,
          mapViewStyle,
          showSafeRouteRef.current,
          layerModeRef.current,
          riskZonesRef.current,
          incidentsRef.current
        );
      } catch (err) {
        console.error('Failed to setup layers on style load:', err);
      }
    });
  }, [mapViewStyle]);

  // 3. Update Safe Route visibility
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (map.getLayer('safe-route-line')) {
      map.setPaintProperty('safe-route-line', 'line-opacity', showSafeRoute ? 0.95 : 0);
    }
  }, [showSafeRoute]);

  // 4. Update User Location Ring Marker (or remove if cleared)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (!userLocation) {
      if (userMarkerRef.current) {
        userMarkerRef.current.remove();
        userMarkerRef.current = null;
      }
      return;
    }

    if (!userMarkerRef.current) {
      const el = document.createElement('div');
      el.className = 'relative flex items-center justify-center z-30';
      el.setAttribute('aria-label', 'Current detected user location');
      el.innerHTML = `
        <span class="absolute inline-flex h-7 w-7 rounded-full bg-[#23483A]/25 border border-[#23483A]"></span>
        <div class="relative w-3.5 h-3.5 rounded-full bg-[#23483A] border-2 border-[#FAF9F3] shadow-md"></div>
      `;
      userMarkerRef.current = new maplibregl.Marker({ element: el })
        .setLngLat(userLocation)
        .addTo(map);
    } else {
      userMarkerRef.current.setLngLat(userLocation);
    }
  }, [userLocation]);

  // 5. Update Layer mode paint properties
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !map.getLayer('ne-states-fill')) return;

    if (layerMode === 'risk' || layerMode === 'terrain') {
      map.setPaintProperty('ne-states-fill', 'fill-color', [
        'case',
        ['boolean', ['feature-state', 'hover'], false],
        '#23483A',
        ['==', ['get', 'riskLevel'], 'HIGH'], '#C6533C',
        ['==', ['get', 'riskLevel'], 'MEDIUM'], '#D88A32',
        '#23483A',
      ]);
      map.setPaintProperty('ne-states-fill', 'fill-opacity', [
        'case',
        ['boolean', ['feature-state', 'hover'], false],
        mapViewStyle === 'terrain' ? 0.34 : 0.24,
        mapViewStyle === 'terrain' ? 0.16 : 0.1,
      ]);
    } else if (layerMode === 'rainfall') {
      map.setPaintProperty('ne-states-fill', 'fill-color', '#536A72');
      map.setPaintProperty('ne-states-fill', 'fill-opacity', 0.18);
    }
  }, [layerMode, mapViewStyle]);

  // 6. Fly camera cleanly to explicit focus requests (My Area / Reset / Selections)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !focusLocation) return;
    map.flyTo({
      center: [focusLocation.lng, focusLocation.lat],
      zoom: focusLocation.zoom ?? 9.5,
      pitch: mapViewStyleRef.current === 'terrain' ? 48 : 0,
      bearing: mapViewStyleRef.current === 'terrain' ? -14 : 0,
      duration: 1200,
    });
  }, [focusLocation]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || resetViewSeq === 0) return;
    map.flyTo({
      center: NE_CENTER,
      zoom: 5.8,
      pitch: mapViewStyleRef.current === 'terrain' ? 48 : 0,
      bearing: mapViewStyleRef.current === 'terrain' ? -14 : 0,
      duration: 1100,
    });
  }, [resetViewSeq]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (selectedStation) {
      map.flyTo({
        center: [selectedStation.lng, selectedStation.lat],
        zoom: 8.5,
        pitch: mapViewStyleRef.current === 'terrain' ? 48 : 0,
        bearing: mapViewStyleRef.current === 'terrain' ? -14 : 0,
        duration: 1000,
      });
    } else if (selectedState) {
      map.flyTo({
        center: [selectedState.center[1], selectedState.center[0]],
        zoom: 7.5,
        pitch: mapViewStyleRef.current === 'terrain' ? 48 : 0,
        bearing: mapViewStyleRef.current === 'terrain' ? -14 : 0,
        duration: 1100,
      });
    }
  }, [selectedState, selectedStation]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !selectedRiskZone || selectedRiskZone.lat == null || selectedRiskZone.lng == null) return;

    map.flyTo({
      center: [selectedRiskZone.lng, selectedRiskZone.lat],
      zoom: 9.0,
      pitch: mapViewStyleRef.current === 'terrain' ? 48 : 0,
      bearing: mapViewStyleRef.current === 'terrain' ? -14 : 0,
      duration: 1000,
    });
  }, [selectedRiskZone]);

  // 7. Efficient GeoJSON Source updates for Risk Zones & Incidents (no recreating DOM nodes!)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || isMapLoading) return;

    const stateSource = map.getSource('ne-states-source') as maplibregl.GeoJSONSource | undefined;
    if (stateSource?.setData) {
      /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
      stateSource.setData(getNeStatesGeoJsonWithLiveRisk(riskZones) as any);
    }

    const riskSource = map.getSource('risk-zones-source') as maplibregl.GeoJSONSource | undefined;
    if (riskSource?.setData) {
      /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
      riskSource.setData(getRiskZonesGeoJson(riskZones) as any);
    }
  }, [riskZones, isMapLoading]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || isMapLoading) return;

    const incidentSource = map.getSource('incidents-source') as maplibregl.GeoJSONSource | undefined;
    if (incidentSource?.setData) {
      /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
      incidentSource.setData(getIncidentsGeoJson(incidents) as any);
    }
  }, [incidents, isMapLoading]);

  return (
    <div className="relative w-full h-[calc(100vh-140px)] min-h-[460px] rounded-2xl overflow-hidden shadow-inner border border-[#C7B89B]/60 bg-[#E8E6DC]">
      <div
        ref={mapContainerRef}
        className="w-full h-full"
        aria-label="Northeast India 3D Risk Monitoring Map"
      />

      {mapInitError && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center p-6 bg-[#F4F1E8] text-center space-y-2">
          <AlertOctagon className="w-8 h-8 text-[#8E2F2B]" />
          <p className="text-sm font-heading font-bold text-[#202622]">{mapInitError}</p>
          <p className="text-xs font-mono text-[#536A72] max-w-md">
            Risk telemetry and My Area assessment cards remain active via the controls below.
          </p>
        </div>
      )}

      {/* Live Status Indicators (ML Risk + Incidents) — positioned cleanly below MapControlsOverlay top bar */}
      <div className="absolute top-24 sm:top-16 left-2.5 sm:left-4 z-20 pointer-events-auto flex flex-col space-y-1.5 max-w-[calc(100%-1.5rem)]">
        {tileWarning && (
          <div className="flex items-center space-x-2 px-3 py-1 rounded-xl bg-[#202622]/90 border border-[#D88A32]/50 text-[#FAF9F3] shadow text-[11px] font-mono">
            <AlertOctagon className="w-3.5 h-3.5 text-[#D88A32] shrink-0" />
            <span>Map tiles degraded — risk data remains active</span>
          </div>
        )}

        {/* Public Read-Only ML Risk Telemetry Status */}
        {isRiskLoading ? (
          <div className="flex items-center space-x-2 px-3 py-1.5 rounded-xl bg-[#202622]/90 backdrop-blur-md border border-[#C7B89B]/40 text-[#FAF9F3] shadow-md text-xs font-mono">
            <Loader2 className="w-3.5 h-3.5 text-[#D88A32] animate-spin" />
            <span>Loading ML risk telemetry...</span>
          </div>
        ) : riskError ? (
          <div className="flex items-center space-x-2 px-3 py-1.5 rounded-xl bg-[#8E2F2B]/95 backdrop-blur-md border border-[#FF5252]/50 text-white shadow-lg text-xs font-mono">
            <AlertOctagon className="w-4 h-4 text-red-200 shrink-0" />
            <span className="max-w-[220px] truncate">{riskError}</span>
            {onRetryRisk && (
              <button
                onClick={onRetryRisk}
                className="ml-1 px-2 py-0.5 rounded bg-white/20 hover:bg-white/30 text-[10px] font-bold cursor-pointer transition-colors"
              >
                Retry
              </button>
            )}
          </div>
        ) : riskZones && riskZones.length > 0 ? (
          <div className="flex items-center space-x-2 px-3 py-1.5 rounded-xl bg-[#202622]/90 backdrop-blur-md border border-[#23483A]/80 text-[#FAF9F3] shadow-md text-xs font-mono">
            <span className="w-2 h-2 rounded-full bg-[#00FF66]"></span>
            <span>ML Risk: {riskZones.length} Zone{riskZones.length > 1 ? 's' : ''}</span>
          </div>
        ) : (
          <div className="flex items-center space-x-2 px-3 py-1.5 rounded-xl bg-[#202622]/85 backdrop-blur-md border border-[#C7B89B]/30 text-[#FAF9F3] shadow-md text-xs font-mono">
            <span className="w-2 h-2 rounded-full bg-[#536A72]"></span>
            <span>ML Risk: 0 cached zones</span>
          </div>
        )}

        {/* Authenticated Live Incidents Status Indicator */}
        {authStatus !== 'authenticated' ? (
          <div className="flex items-center space-x-2 px-3 py-1.5 rounded-xl bg-[#202622]/90 backdrop-blur-md border border-[#C7B89B]/40 text-[#FAF9F3] shadow-md text-xs font-mono">
            <ShieldAlert className="w-3.5 h-3.5 text-[#D88A32]" />
            <span>Sign in to view live incident reports</span>
          </div>
        ) : isIncidentsLoading ? (
          <div className="flex items-center space-x-2 px-3 py-1.5 rounded-xl bg-[#202622]/90 backdrop-blur-md border border-[#C7B89B]/40 text-[#FAF9F3] shadow-md text-xs font-mono">
            <Loader2 className="w-3.5 h-3.5 text-[#D88A32] animate-spin" />
            <span>Loading live incidents...</span>
          </div>
        ) : incidentError ? (
          <div className="flex items-center space-x-2 px-3 py-1.5 rounded-xl bg-[#8E2F2B]/95 backdrop-blur-md border border-[#FF5252]/50 text-white shadow-lg text-xs font-mono">
            <AlertOctagon className="w-4 h-4 text-red-200 shrink-0" />
            <span className="max-w-[220px] truncate">{incidentError}</span>
            {onRetryIncidents && (
              <button
                onClick={onRetryIncidents}
                className="ml-1 px-2 py-0.5 rounded bg-white/20 hover:bg-white/30 text-[10px] font-bold cursor-pointer transition-colors"
              >
                Retry
              </button>
            )}
          </div>
        ) : incidents && incidents.length > 0 ? (
          <div className="flex items-center space-x-2 px-3 py-1.5 rounded-xl bg-[#202622]/90 backdrop-blur-md border border-[#23483A]/80 text-[#FAF9F3] shadow-md text-xs font-mono">
            <span className="w-2 h-2 rounded-full bg-[#00FF66]"></span>
            <span>Live Incidents: {incidents.length} Active</span>
          </div>
        ) : (
          <div className="flex items-center space-x-2 px-3 py-1.5 rounded-xl bg-[#202622]/85 backdrop-blur-md border border-[#C7B89B]/30 text-[#FAF9F3] shadow-md text-xs font-mono">
            <span className="w-2 h-2 rounded-full bg-[#536A72]"></span>
            <span>Live Incidents: 0 Active</span>
          </div>
        )}
      </div>

      {/* Subtle Map Loading Overlay */}
      {isMapLoading && (
        <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-[#101412]/80 backdrop-blur-sm text-[#FAF9F3] transition-opacity duration-300 pointer-events-none">
          <div className="flex items-center space-x-2.5 px-4 py-2.5 rounded-xl bg-[#202622]/95 border border-[#C7B89B]/30 shadow-lg">
            <Loader2 className="w-4 h-4 text-[#D88A32] animate-spin" />
            <span className="text-xs font-mono font-bold tracking-wide">Loading Regional Map...</span>
          </div>
        </div>
      )}

      <RainCanvasOverlay isActive={layerMode === 'rainfall'} />
    </div>
  );
};
