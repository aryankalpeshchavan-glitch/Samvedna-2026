import { Capacitor } from '@capacitor/core';
import { Geolocation } from '@capacitor/geolocation';
import { LocationData } from '../types/emergency';

export const NER_BOUNDS = {
  latMin: 21.5,
  latMax: 29.6,
  lngMin: 87.9,
  lngMax: 97.6,
} as const;

export function isValidCoordinate(lat: unknown, lng: unknown): lat is number {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

export function isWithinNerCoverage(lat: number | null, lng: number | null): boolean {
  if (typeof lat !== 'number' || typeof lng !== 'number' || !isValidCoordinate(lat, lng)) return false;
  return (
    lat >= NER_BOUNDS.latMin &&
    lat <= NER_BOUNDS.latMax &&
    lng >= NER_BOUNDS.lngMin &&
    lng <= NER_BOUNDS.lngMax
  );
}

let cachedLocation: LocationData = {
  latitude: null,
  longitude: null,
  accuracy: null,
  source: 'none',
  status: 'REQUESTING_LOCATION',
};

type LocationListener = (loc: LocationData) => void;
const listeners = new Set<LocationListener>();
let inFlightPromise: Promise<LocationData> | null = null;

export function subscribeLocation(listener: LocationListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function updateCachedLocation(next: LocationData): LocationData {
  cachedLocation = next;
  listeners.forEach((fn) => {
    try {
      fn(next);
    } catch {
      // ignore listener error
    }
  });
  return next;
}

function isPermissionDeniedError(err: any): boolean {
  if (!err) return false;
  if (err.code === 1) return true;
  const msg = String(err.message || '').toLowerCase();
  return msg.includes('denied') || msg.includes('permission');
}

async function tryNativeOrBrowserGps(forceFresh: boolean): Promise<{ ok: true; data: LocationData } | { ok: false; denied: boolean; message: string }> {
  try {
    if (Capacitor.isNativePlatform()) {
      const permission = await Geolocation.checkPermissions();
      if (permission.location !== 'granted') {
        const req = await Geolocation.requestPermissions();
        if (req.location !== 'granted') {
          return {
            ok: false,
            denied: true,
            message: 'Location permission was denied. Enable GPS permission or select a Northeast India station manually.',
          };
        }
      }
    } else if (typeof navigator === 'undefined' || !navigator.geolocation) {
      return {
        ok: false,
        denied: false,
        message: 'Browser geolocation is not supported on this device.',
      };
    }

    const pos = await Geolocation.getCurrentPosition({
      enableHighAccuracy: true,
      timeout: 8000,
      maximumAge: forceFresh ? 0 : 15000,
    });

    const { latitude, longitude, accuracy } = pos.coords;
    if (!isValidCoordinate(latitude, longitude)) {
      return {
        ok: false,
        denied: false,
        message: 'Device returned invalid GPS coordinates.',
      };
    }

    return {
      ok: true,
      data: {
        latitude,
        longitude,
        accuracy: typeof accuracy === 'number' && Number.isFinite(accuracy) ? accuracy : null,
        source: 'gps',
        status: 'LOCATION_DETECTED',
        timestamp: pos.timestamp || Date.now(),
      },
    };
  } catch (err: any) {
    const denied = isPermissionDeniedError(err);
    return {
      ok: false,
      denied,
      message: denied
        ? 'Location permission was denied. Enable browser location access or choose a Northeast India region on the map.'
        : err?.message || 'GPS position unavailable.',
    };
  }
}

async function tryIpFallback(): Promise<LocationData> {
  const apis = [
    'https://freeipapi.com/api/json',
    'https://ipwho.is/',
    'https://ipapi.co/json/',
  ];

  for (const url of apis) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (res.ok) {
        const data = await res.json();
        const rawLat = data.latitude ?? data.lat;
        const rawLng = data.longitude ?? data.lng ?? data.lon;
        const lat = Number(rawLat);
        const lng = Number(rawLng);
        if (rawLat !== undefined && rawLng !== undefined && isValidCoordinate(lat, lng)) {
          const city = [data.city || data.cityName, data.region || data.regionName, data.countryName || data.country_name]
            .filter(Boolean)
            .join(', ');
          return {
            latitude: lat,
            longitude: lng,
            accuracy: 5000,
            addressName: city || undefined,
            source: 'ip',
            status: 'LOCATION_DETECTED',
            timestamp: Date.now(),
          };
        }
      }
    } catch {
      // try next IP geolocation fallback
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    latitude: null,
    longitude: null,
    accuracy: null,
    source: 'none',
    status: 'LOCATION_UNAVAILABLE',
    errorMessage: 'Unable to determine your location automatically. Check location settings or pick a district on the map.',
  };
}

export async function getCurrentLocation(forceFresh = false): Promise<LocationData> {
  if (
    !forceFresh &&
    cachedLocation.status === 'LOCATION_DETECTED' &&
    isValidCoordinate(cachedLocation.latitude, cachedLocation.longitude) &&
    cachedLocation.source === 'gps' &&
    cachedLocation.timestamp &&
    Date.now() - cachedLocation.timestamp < 30000
  ) {
    return cachedLocation;
  }

  if (inFlightPromise && !forceFresh) {
    return inFlightPromise;
  }

  const run = async (): Promise<LocationData> => {
    const gps = await tryNativeOrBrowserGps(forceFresh);
    if (gps.ok) {
      return updateCachedLocation(gps.data);
    }

    if (gps.denied) {
      return updateCachedLocation({
        latitude: null,
        longitude: null,
        accuracy: null,
        source: 'none',
        status: 'PERMISSION_DENIED',
        errorMessage: gps.message,
      });
    }

    // GPS unavailable or timed out: try network IP fallback
    const ipLoc = await tryIpFallback();
    return updateCachedLocation(ipLoc);
  };

  inFlightPromise = run().finally(() => {
    inFlightPromise = null;
  });
  return inFlightPromise;
}

export function getCachedLocation(): LocationData {
  return cachedLocation;
}
