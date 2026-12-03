import test, { describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  getAuthInfo,
  getAuthToken,
  setAuthToken,
  isOperationsRole,
  isAuthenticated,
  login,
  logout,
  assessLocationCoverage,
} from '../src/services/api';
import {
  isValidCoordinate,
  isWithinNerCoverage,
  getCurrentLocation,
  subscribeLocation,
} from '../src/services/location';

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.map.set(k, v); }
  removeItem(k: string) { this.map.delete(k); }
  clear() { this.map.clear(); }
}

function makeJwt(role: string, expOffsetSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ sub: '42', role, exp: Math.floor(Date.now() / 1000) + expOffsetSeconds })
  ).toString('base64url');
  return `${header}.${payload}.sig`;
}

describe('Auth Security, Session Persistence & Location Reliability Tests', () => {
  const origFetch = globalThis.fetch;
  const origLocalStorage = (globalThis as any).localStorage;
  const origNav = (globalThis as any).navigator;

  beforeEach(() => {
    (globalThis as any).localStorage = new MemoryStorage();
    setAuthToken(null);
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    (globalThis as any).localStorage = origLocalStorage;
    Object.defineProperty(globalThis, 'navigator', { value: origNav, configurable: true });
    setAuthToken(null);
  });

  test('1. No hardcoded guest credentials exist anywhere in frontend/src', () => {
    const srcRoot = path.resolve(process.cwd(), 'src');
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
    const files = walk(srcRoot);
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      assert.ok(!content.includes('9999000002'), `Found hardcoded guest phone in ${file}`);
      assert.ok(!content.includes('CitizenPass123'), `Found hardcoded guest password in ${file}`);
      assert.ok(!content.includes('ensureAuthToken'), `Found removed ensureAuthToken helper in ${file}`);
    }
  });

  test('2. Unauthenticated, citizen, officer roles & expired JWT clearing work properly', () => {
    assert.strictEqual(getAuthInfo().status, 'unauthenticated');
    assert.strictEqual(isAuthenticated(), false);

    // Citizen token is authenticated but NEVER elevated to officer/admin
    const citizenJwt = makeJwt('citizen', 3600);
    setAuthToken(citizenJwt);
    const citizenInfo = getAuthInfo();
    assert.strictEqual(citizenInfo.status, 'authenticated');
    assert.strictEqual(citizenInfo.role, 'citizen');
    assert.strictEqual(isOperationsRole(citizenInfo.role), false);

    // Officer token grants operations role
    const officerJwt = makeJwt('officer', 3600);
    setAuthToken(officerJwt);
    assert.strictEqual(isOperationsRole(getAuthInfo().role), true);

    // Expired JWT resets cleanly to unauthenticated and clears storage
    const expiredJwt = makeJwt('officer', -60);
    setAuthToken(expiredJwt);
    assert.strictEqual(getAuthInfo().status, 'unauthenticated');
    assert.strictEqual(getAuthToken(), null);
  });

  test('3. login persists JWT & role, logout clears them, 401 surfaces clear error', async () => {
    const token = makeJwt('officer', 1800);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/auth/login')) {
        return new Response(JSON.stringify({ access_token: token, role: 'officer' }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const res = await login('+919876543210', 'secretpass');
    assert.strictEqual(res.role, 'officer');
    assert.strictEqual(getAuthToken(), token);

    logout();
    assert.strictEqual(getAuthToken(), null);
    assert.strictEqual(getAuthInfo().status, 'unauthenticated');

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ detail: 'Invalid credentials' }), { status: 401 })) as typeof fetch;

    await assert.rejects(() => login('+919876543210', 'wrong'), (err: any) => err.status === 401);
  });

  test('4. assessLocationCoverage calls /risk/coverage cleanly without auth secrets', async () => {
    let seenUrl = '';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seenUrl = String(input);
      return new Response(
        JSON.stringify({
          in_coverage: false,
          coverage_region: 'Northeast India (NER)',
          data_status: 'outside_coverage',
          message: 'Your current location is outside the presently supported model coverage.',
          lat: 18.5204,
          lng: 73.8567,
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const cov = await assessLocationCoverage(18.5204, 73.8567, true);
    assert.ok(seenUrl.includes('/risk/coverage?lat=18.5204&lng=73.8567&resolve_live=true'));
    assert.strictEqual(cov.in_coverage, false);
    assert.strictEqual(cov.data_status, 'outside_coverage');
  });

  test('5. isValidCoordinate handles 0 and rejects invalid numbers; isWithinNerCoverage enforces NER domain', () => {
    assert.strictEqual(isValidCoordinate(0, 0), true);
    assert.strictEqual(isValidCoordinate(26.1445, 91.7362), true);
    assert.strictEqual(isValidCoordinate(null, 91.7362), false);
    assert.strictEqual(isValidCoordinate(NaN, 91.7362), false);
    assert.strictEqual(isValidCoordinate(95, 91.7362), false);
    assert.strictEqual(isValidCoordinate(26.1445, 190), false);

    assert.strictEqual(isWithinNerCoverage(26.1445, 91.7362), true);  // Guwahati
    assert.strictEqual(isWithinNerCoverage(27.3389, 88.6065), true);  // Gangtok
    assert.strictEqual(isWithinNerCoverage(18.5204, 73.8567), false); // Pune
    assert.strictEqual(isWithinNerCoverage(51.5074, -0.1278), false); // London
  });

  test('6. getCurrentLocation prioritizes browser GPS and honors permission denial cleanly', async () => {
    const events: string[] = [];
    const unsub = subscribeLocation((loc) => events.push(`${loc.status}:${loc.source}`));

    // Case A: GPS granted -> returns GPS coordinates with source='gps'
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        geolocation: {
          getCurrentPosition: (success: PositionCallback) => {
            success({
              coords: {
                latitude: 26.1445,
                longitude: 91.7362,
                accuracy: 18,
                altitude: null,
                altitudeAccuracy: null,
                heading: null,
                speed: null,
                toJSON: () => ({}),
              },
              timestamp: Date.now(),
              toJSON: () => ({}),
            } as GeolocationPosition);
          },
        },
      },
      configurable: true,
    });

    const gpsLoc = await getCurrentLocation(true);
    assert.strictEqual(gpsLoc.status, 'LOCATION_DETECTED');
    assert.strictEqual(gpsLoc.source, 'gps');
    assert.strictEqual(gpsLoc.latitude, 26.1445);
    assert.strictEqual(gpsLoc.accuracy, 18);

    // Case B: GPS denied -> returns PERMISSION_DENIED without silently falling back to IP
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        geolocation: {
          getCurrentPosition: (_s: PositionCallback, error: PositionErrorCallback) => {
            error({
              code: 1,
              message: 'User denied Geolocation',
              PERMISSION_DENIED: 1,
              POSITION_UNAVAILABLE: 2,
              TIMEOUT: 3,
            } as GeolocationPositionError);
          },
        },
      },
      configurable: true,
    });

    const deniedLoc = await getCurrentLocation(true);
    assert.strictEqual(deniedLoc.status, 'PERMISSION_DENIED');
    assert.strictEqual(deniedLoc.latitude, null);
    assert.ok(events.includes('PERMISSION_DENIED:none'));

    unsub();
  });
});
