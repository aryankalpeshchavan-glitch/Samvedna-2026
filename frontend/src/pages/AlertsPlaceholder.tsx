import React, { useRef, useEffect, useState, useCallback } from 'react';
import { Card } from '../components/ui/Card';
import { DataSourceBadge } from '../components/ui/DataSourceBadge';
import { Badge } from '../components/ui/Badge';
import { animatePageEnter } from '../animations/pageTransitions';
import { useTranslation } from '../i18n/LanguageContext';
import { AudioAlertButton } from '../components/ui/AudioAlertButton';
import { Bell, ShieldAlert, AlertTriangle, Loader2, RefreshCw, Info } from 'lucide-react';
import { getNotifications, getRisk, getAuthInfo, AuthInfo } from '../services/api';
import { NotificationOut, RiskZoneOut, classifyRiskLevel } from '../types/api';

export const AlertsPlaceholder: React.FC = () => {
  const containerRef = useRef<HTMLDivElement>(null);
  const { t } = useTranslation();

  const [authInfo, setAuthInfo] = useState<AuthInfo>(() => getAuthInfo());
  const [notifications, setNotifications] = useState<NotificationOut[]>([]);
  const [elevatedZones, setElevatedZones] = useState<RiskZoneOut[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onAuthChange = () => setAuthInfo(getAuthInfo());
    window.addEventListener('crisiscore-auth-change', onAuthChange);
    return () => window.removeEventListener('crisiscore-auth-change', onAuthChange);
  }, []);

  const fetchAlerts = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const riskPromise = getRisk(undefined, '24h', 1, signal).catch(() => [] as RiskZoneOut[]);
      const notifPromise =
        authInfo.status === 'authenticated'
          ? getNotifications(signal)
          : Promise.resolve([] as NotificationOut[]);

      const [zones, notifs] = await Promise.all([riskPromise, notifPromise]);
      if (signal?.aborted) return;

      const elevated = (Array.isArray(zones) ? zones : []).filter(
        (z) => classifyRiskLevel(z.risk_score) !== 'LOW'
      );
      setElevatedZones(elevated);
      setNotifications(Array.isArray(notifs) ? notifs : []);
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) return;
      if (err?.status === 401) {
        setNotifications([]);
      } else {
        setError(err?.message || 'Unable to fetch live dispatch notifications.');
      }
    } finally {
      if (!signal?.aborted) {
        setLoading(false);
      }
    }
  }, [authInfo.status]);

  useEffect(() => {
    animatePageEnter(containerRef.current);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    fetchAlerts(controller.signal);
    return () => controller.abort();
  }, [fetchAlerts]);

  const hasLiveAlerts = notifications.length > 0 || elevatedZones.length > 0;
  const alert1Title = t('evac.title');
  const alert1Body = t('evac.subtitle');
  const alert2Title = t('hazards.FLASH_FLOOD');
  const alert2Body = t('report.offlineSuccessMessage', { category: t('hazards.FLASH_FLOOD') });

  return (
    <div ref={containerRef} className="pb-28 lg:pb-10 pt-4 px-4 max-w-xl mx-auto space-y-4 font-sans">
      <div className="flex items-center justify-between pb-2 border-b border-[#C7B89B]/60">
        <div>
          <span className="text-xs font-mono font-bold text-[#23483A] uppercase tracking-widest block">
            {t('alerts.headerTag')}
          </span>
          <h2 className="text-xl font-heading font-black text-[#202622] uppercase tracking-wide py-0.5">
            {t('alerts.title')}
          </h2>
        </div>
        <div className="flex items-center space-x-2">
          <button
            type="button"
            onClick={() => fetchAlerts()}
            disabled={loading}
            className="p-2 rounded-xl bg-[#FAF9F3] border border-[#C7B89B] text-[#202622] hover:bg-[#E8E6DC] cursor-pointer disabled:opacity-50"
            aria-label="Refresh alerts"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <DataSourceBadge type={hasLiveAlerts ? 'live' : 'synthetic'} />
        </div>
      </div>

      <div className="flex items-center justify-between p-3.5 rounded-xl bg-[#FAF9F3] border border-[#C7B89B]/70 text-xs font-mono shadow-xs">
        <div className="flex items-center space-x-2 text-[#202622]">
          <ShieldAlert className="w-4 h-4 text-[#23483A] shrink-0" />
          <span>{t('alerts.sub')}</span>
        </div>
        {authInfo.status !== 'authenticated' && (
          <button
            type="button"
            onClick={() => window.dispatchEvent(new CustomEvent('open-operations-auth'))}
            className="ml-2 px-2.5 py-1 rounded-lg bg-[#23483A] text-[#FAF9F3] text-[11px] font-bold hover:bg-[#1b382d] cursor-pointer shrink-0"
          >
            Sign In
          </button>
        )}
      </div>

      {loading && (
        <div className="p-4 rounded-2xl bg-[#FAF9F3] border border-[#C7B89B] flex items-center justify-center space-x-2 text-xs font-mono text-[#202622]">
          <Loader2 className="w-4 h-4 text-[#23483A] animate-spin" />
          <span>Checking live alerts &amp; regional risk warnings...</span>
        </div>
      )}

      {error && (
        <div className="p-3.5 rounded-2xl bg-[#8E2F2B]/10 border border-[#8E2F2B]/50 text-[#8E2F2B] text-xs font-mono flex items-center justify-between">
          <div className="flex items-center space-x-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => fetchAlerts()}
            className="px-2.5 py-1 rounded bg-[#8E2F2B] text-white text-[11px] font-bold hover:bg-[#702420] cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {/* Live Elevated Risk Warnings from Backend */}
      {elevatedZones.length > 0 && (
        <div className="space-y-3">
          <h3 className="text-xs font-mono font-bold uppercase tracking-wider text-[#23483A]">
            Active Elevated Risk Zones ({elevatedZones.length})
          </h3>
          {elevatedZones.map((zone) => {
            const lvl = classifyRiskLevel(zone.risk_score);
            return (
              <Card key={zone.id} className="p-4 border-2 border-[#C6533C] bg-[#FAF9F3] space-y-2 shadow-sm">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-heading font-bold text-[#8E2F2B] uppercase tracking-wider flex items-center">
                    <Bell className="w-4 h-4 mr-1.5" /> ML Risk Advisory • {zone.state || `Zone ${zone.id.slice(0, 8)}`}
                  </span>
                  <Badge level={lvl} />
                </div>
                <p className="text-xs text-[#202622] font-mono">
                  Risk Probability: <strong>{(zone.risk_score * 100).toFixed(1)}%</strong> • Horizon: {zone.horizon_hours}h • Status:{' '}
                  <strong className="uppercase">{zone.data_status || zone.data_label || 'live'}</strong>
                </p>
                <div className="text-[11px] font-mono text-[#536A72]">
                  Coordinates: {zone.lat?.toFixed(3)}°N, {zone.lng?.toFixed(3)}°E • Computed:{' '}
                  {new Date(zone.computed_at).toLocaleString()}
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {/* Live Dispatch Notifications from Backend */}
      {notifications.length > 0 && (
        <div className="space-y-3">
          <h3 className="text-xs font-mono font-bold uppercase tracking-wider text-[#23483A]">
            Live Dispatch Notifications ({notifications.length})
          </h3>
          {notifications.map((n, idx) => (
            <Card key={String(n.id ?? idx)} className="p-4 border border-[#23483A]/40 bg-[#FAF9F3] space-y-2 shadow-sm">
              <div className="flex items-center justify-between">
                <span className="text-xs font-heading font-bold text-[#23483A] uppercase">
                  Channel: {n.channel || 'dispatch'} • {n.status || 'sent'}
                </span>
                <DataSourceBadge type={n.data_label === 'synthetic' ? 'synthetic' : 'live'} size="sm" />
              </div>
              <p className="text-xs text-[#202622] font-medium leading-relaxed">
                {n.message || 'Operational alert dispatched.'}
              </p>
              {(n.sent_at || n.created_at) && (
                <div className="text-[11px] font-mono text-[#536A72]">
                  {new Date(n.sent_at || n.created_at || '').toLocaleString()}
                </div>
              )}
            </Card>
          ))}
        </div>
      )}

      {/* Clearly Labeled Demonstration Advisory Cards (when no live alerts exist or for preview) */}
      <div className="space-y-3 pt-1">
        <div
          role="note"
          className="px-3.5 py-2 rounded-xl bg-[#D88A32]/15 border border-[#D88A32]/60 text-[#7A4915] text-xs font-mono font-bold flex items-center space-x-2"
        >
          <Info className="w-4 h-4 shrink-0" />
          <span>DEMONSTRATION DATA — NOT AN OFFICIAL ALERT</span>
        </div>

        {/* Critical Scenario Advisory Sample */}
        <Card className="p-5 border-2 border-[#8E2F2B] bg-[#FAF9F3] space-y-3 shadow-md">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-heading font-bold text-[#8E2F2B] uppercase tracking-wider flex items-center">
              <Bell className="w-4 h-4 mr-1.5 shrink-0" /> Sample Critical Scenario
            </span>
            <Badge level="CRITICAL" />
          </div>

          <h3 className="text-base font-heading font-bold text-[#202622]">
            {alert1Title}
          </h3>

          <p className="text-xs text-[#202622] leading-relaxed font-medium">
            {alert1Body}
          </p>

          <div className="pt-2 flex items-center justify-between border-t border-[#E8E6DC] text-[11px] font-mono text-[#536A72]">
            <span>Sample Drill • Demonstration Feed</span>
            <AudioAlertButton text={`${alert1Title}. ${alert1Body}`} size="sm" />
          </div>
        </Card>

        {/* High Flash Flood Advisory Sample */}
        <Card className="p-5 border-2 border-[#D88A32] bg-[#FAF9F3] space-y-3 shadow-sm">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-heading font-bold text-[#7A4915] uppercase tracking-wider flex items-center">
              <Bell className="w-4 h-4 mr-1.5 shrink-0" /> {alert2Title} (Sample)
            </span>
            <Badge level="HIGH" />
          </div>

          <h3 className="text-base font-heading font-bold text-[#202622]">
            {alert2Title} Advisory Sample
          </h3>

          <p className="text-xs text-[#202622] leading-relaxed font-medium">
            {alert2Body}
          </p>

          <div className="pt-2 flex items-center justify-between border-t border-[#E8E6DC] text-[11px] font-mono text-[#536A72]">
            <span>Sample Hydro-Mesh Scenario • Not Official</span>
            <AudioAlertButton text={`${alert2Title}. ${alert2Body}`} size="sm" />
          </div>
        </Card>
      </div>
    </div>
  );
};
