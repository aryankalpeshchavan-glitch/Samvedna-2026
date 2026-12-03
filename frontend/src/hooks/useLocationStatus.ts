import { useState, useEffect, useCallback } from 'react';
import { LocationData } from '../types/emergency';
import { getCurrentLocation, getCachedLocation, subscribeLocation } from '../services/location';

export function useLocationStatus(): {
  location: LocationData;
  refreshLocation: (forceFresh?: boolean) => Promise<LocationData>;
} {
  const [location, setLocation] = useState<LocationData>(getCachedLocation());

  const refreshLocation = useCallback(async (forceFresh = false) => {
    setLocation((prev) => ({ ...prev, status: 'REQUESTING_LOCATION' }));
    const loc = await getCurrentLocation(forceFresh);
    setLocation(loc);
    return loc;
  }, []);

  useEffect(() => {
    const unsub = subscribeLocation((loc) => setLocation(loc));
    refreshLocation(false);
    return unsub;
  }, [refreshLocation]);

  return { location, refreshLocation };
}
