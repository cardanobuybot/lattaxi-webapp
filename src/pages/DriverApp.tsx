import { useState, useEffect, useRef, Component, type ReactNode, type ErrorInfo } from 'react';
import MapPicker from '../components/MapPicker';
import type { Category, RideHistoryItem, StripeDriverStatus } from '../api';
import { registerDriver, setDriverStatus, getRideStatus, getDriverHistory, getDriverEarnings, reportNoShow, authHeaders, getStripeDriverStatus, createStripeOnboardLink } from '../api';
import { haptic } from '../telegram';

interface EBState {
  error: Error | null;
  errorInfo: ErrorInfo | null;
  autoRetried: boolean;
  detailsOpen: boolean;
}

class DriverErrorBoundary extends Component<{ children: ReactNode }, EBState> {
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { error: null, errorInfo: null, autoRetried: false, detailsOpen: false };
  }

  static getDerivedStateFromError(error: Error): Partial<EBState> { return { error }; }

  componentDidCatch(error: Error, info: ErrorInfo) {
    this.setState({ errorInfo: info });
    console.error('[DriverApp] ErrorBoundary caught:', error.message, '\n' + (info.componentStack ?? ''));
    // Auto-retry once if this is the first error
    if (!this.state.autoRetried) {
      this.retryTimer = setTimeout(() => {
        this.setState({ error: null, errorInfo: null, autoRetried: true });
      }, 700);
    }
  }

  componentWillUnmount() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
  }

  render() {
    const { error, errorInfo, autoRetried, detailsOpen } = this.state;
    if (!error) return this.props.children;

    // During auto-retry window (before timeout fires) show spinner, not the error
    if (!autoRetried) {
      return (
        <div className="flex items-center justify-center h-full bg-[#0f1117]">
          <div className="text-center space-y-3">
            <div className="text-4xl animate-spin">🚕</div>
            <div className="text-slate-400 text-sm">Atkārtoti mēģina...</div>
          </div>
        </div>
      );
    }

    // Build safe diagnostics (no tokens or personal data)
    const stackLines = (error.stack ?? '').split('\n').slice(0, 6).join('\n');
    const compLine = (errorInfo?.componentStack ?? '').split('\n').filter(l => l.trim()).slice(0, 1).join('');
    const hasMaps = typeof window.google?.maps !== 'undefined' ? 'jā' : 'nē';
    const hasInitData = Boolean(window.Telegram?.WebApp?.initData) ? 'jā' : 'nē';

    return (
      <div className="flex items-center justify-center h-full bg-[#0f1117]">
        <div className="text-center space-y-4 px-8 max-w-sm w-full">
          <div className="text-slate-400 text-sm">Neparedzēta kļūda. Mēģiniet vēlreiz.</div>
          <button
            onClick={() => this.setState({ error: null, errorInfo: null, detailsOpen: false })}
            className="bg-[#FFCC00] text-[#0f1117] font-bold py-3 px-6 rounded-2xl text-sm w-full">
            Mēģināt vēlreiz
          </button>
          <button
            onClick={() => this.setState(s => ({ detailsOpen: !s.detailsOpen }))}
            className="text-slate-600 text-xs underline">
            {detailsOpen ? '▴ Aizvērt detaļas' : '▾ Detaļas'}
          </button>
          {detailsOpen && (
            <div className="text-left bg-[#1a1d27] rounded-xl p-3 space-y-1 text-xs font-mono break-all">
              <p className="text-red-400">{error.message}</p>
              <p className="text-slate-500 whitespace-pre-wrap">{stackLines}</p>
              {compLine && <p className="text-slate-600">Komponents: {compLine}</p>}
              <p className="text-slate-600">Ceļš: {window.location.pathname}</p>
              <p className="text-slate-600">google.maps: {hasMaps}</p>
              <p className="text-slate-600">initData: {hasInitData}</p>
            </div>
          )}
        </div>
      </div>
    );
  }
}

const API = 'https://api.telegramtaxi.eu';

interface Props { telegramId: number; userName: string }
type DriverStep = 'register' | 'dashboard' | 'offer' | 'active' | 'history' | 'earnings' | 'pending' | 'rejected';

interface OfferData {
  rideId: number; offerId: number;
  pickup: string; dropoff: string;
  price: string; distanceKm: string;
  pickupLat: number; pickupLng: number;
  dropoffLat: number; dropoffLng: number;
  passengerComment: string | null;
}

function playOfferSound() {
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    void ctx.resume();
    [0, 0.25].forEach((delay, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.connect(g); g.connect(ctx.destination);
      o.frequency.value = i === 0 ? 880 : 1100;
      const t = ctx.currentTime + delay;
      g.gain.setValueAtTime(0.35, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.22);
      o.start(t); o.stop(t + 0.22);
    });
    setTimeout(() => { void ctx.close(); }, 800);
  } catch { /* audio not available */ }
}

const CATS: { id: Category; icon: string; label: string }[] = [
  { id: 'economy', icon: '🚗', label: 'Economy' },
  { id: 'comfort', icon: '🚙', label: 'Comfort' },
  { id: 'xl',      icon: '🚐', label: 'XL'      },
];

async function updateDriverLocation(telegramId: number, lat: number, lng: number) {
  try {
    await fetch(`${API}/drivers/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ telegram_id: telegramId, lat, lng }),
    });
  } catch { /* ignore */ }
}

async function updateRideStatus(rideId: number, status: string, telegramId: number, pos?: { lat: number; lng: number }) {
  await fetch(`${API}/rides/${rideId}/update-status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({
      status,
      driver_telegram_id: telegramId,
      ...(pos ? { actual_lat: pos.lat, actual_lng: pos.lng } : {}),
    }),
  });
}

async function respondToOffer(offerId: number, accept: boolean, telegramId: number): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`${API}/driver-offers/${offerId}/${accept ? 'accept' : 'reject'}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ driver_telegram_id: telegramId }),
    });
    const data = await res.json().catch(() => null);
    return { ok: Boolean(res.ok && data?.ok), error: data?.error };
  } catch {
    return { ok: false };
  }
}

function DriverAppInner({ telegramId, userName }: Props) {
  const [step, setStep]           = useState<DriverStep>('register');
  const [online, setOnline]       = useState(false);
  const [category, setCategory]   = useState<Category>('economy');
  const [car, setCar]             = useState('');
  const [carMake, setCarMake]     = useState('');
  const [carModel, setCarModel]   = useState('');
  const [carColor, setCarColor]   = useState('');
  const [carNumber, setCarNumber] = useState('');
  const [driverName, setDriverName] = useState('');
  const [driverDbId, setDriverDbId] = useState<number | null>(null);
  const [offer, setOffer]         = useState<OfferData | null>(null);
  const [activeRideId, setActiveRideId] = useState<number | null>(null);
  const [rideStatus, setRideStatus]     = useState<string>('');
  const [activePickup, setActivePickup] = useState<{ lat: number; lng: number; address: string } | null>(null);
  const [activeDropoff, setActiveDropoff] = useState<{ lat: number; lng: number; address: string } | null>(null);
  const [driverPos, setDriverPos]       = useState<{ lat: number; lng: number } | null>(null);
  const geoWatchRef = useRef<number | null>(null);
  const [history, setHistory]           = useState<RideHistoryItem[]>([]);
  const [histLoading, setHistLoad]      = useState(false);
  const [earnings, setEarnings]         = useState<{ today: string; week: string; month: string; rides_today: number; rides_week: number; tips_today: string } | null>(null);
  const [earningsLoading, setEarningsLoad] = useState(false);
  const [noShowSecsLeft, setNoShowSecsLeft] = useState<number | null>(null);
  const [noShowLoading, setNoShowLoading] = useState(false);
  const [licenseNumber, setLicenseNumber] = useState('');
  const [rejectionReason, setRejectionReason] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const [onlineSecs, setOnlineSecs] = useState(0);
  const [stripeStatus, setStripeStatus] = useState<StripeDriverStatus | null>(null);
  const [stripeLoading, setStripeLoading] = useState(false);
  const [stripeError, setStripeError] = useState<string | null>(null);
  const [loadingInit, setLoadingInit] = useState(true);
  const [initError, setInitError] = useState<{ endpoint: string; status: number } | null>(null);
  const [initAttempt, setInitAttempt] = useState(0);

  useEffect(() => {
    if (!online) { setOnlineSecs(0); return; }
    const start = Date.now();
    const id = window.setInterval(() => setOnlineSecs(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(id);
  }, [online]);

  function showNotice(msg: string) {
    setNotice(msg);
    if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNotice(null), 4000);
  }

  useEffect(() => {
    if (step !== 'dashboard') return;
    getStripeDriverStatus().then(s => setStripeStatus(s)).catch(() => {});
  }, [step]);

  async function handleStripeOnboard() {
    setStripeLoading(true);
    setStripeError(null);
    try {
      const res = await createStripeOnboardLink();
      if (res.ok && res.url) {
        window.Telegram?.WebApp?.openLink(res.url);
      } else {
        setStripeError(res.error || 'Neizdevās izveidot saiti.');
      }
    } catch (e) {
      setStripeError(e instanceof Error ? e.message : 'Kļūda.');
    } finally {
      setStripeLoading(false);
    }
  }

  useEffect(() => {
    if (online && navigator.geolocation) {
      geoWatchRef.current = navigator.geolocation.watchPosition(
        pos => {
          const { latitude: lat, longitude: lng } = pos.coords;
          setDriverPos({ lat, lng });
          updateDriverLocation(telegramId, lat, lng);
        },
        () => {},
        { enableHighAccuracy: true, maximumAge: 10000 }
      );
    } else {
      if (geoWatchRef.current !== null) {
        navigator.geolocation.clearWatch(geoWatchRef.current);
        geoWatchRef.current = null;
      }
    }
    return () => { if (geoWatchRef.current !== null) navigator.geolocation.clearWatch(geoWatchRef.current); };
  }, [online, telegramId]);

  useEffect(() => {
    if (!online || step !== 'dashboard') return;
    const iv = setInterval(async () => {
      try {
        const res = await fetch(`${API}/drivers/${telegramId}/offers/pending`, { headers: authHeaders() });
        if (!res.ok) return;
        const data = await res.json();
        if (data.ok && data.offer) { setOffer(data.offer); setStep('offer'); haptic('heavy'); playOfferSound(); }
      } catch { /* ignore */ }
    }, 3000);
    return () => clearInterval(iv);
  }, [online, step, telegramId]);

  // Resume an already-assigned ride (e.g. accepted via the bot buttons) so the panel shows
  // the active-ride card with Ieradies / Sākt / Pabeigt instead of "waiting for orders".
  useEffect(() => {
    if (step !== 'dashboard' || !driverDbId) return;
    let cancelled = false;
    async function resume() {
      try {
        const r = await fetch(`${API}/rides/active/driver?driver_id=${driverDbId}`, { headers: authHeaders() });
        if (!r.ok) return;
        const data = await r.json();
        const ride = data && data.ok ? data.ride : null;
        if (cancelled || !ride || !ride.id) return;
        if (!['driver_assigned', 'driver_arrived', 'trip_started'].includes(ride.status)) return;
        setActiveRideId(ride.id);
        setRideStatus(ride.status);
        setActivePickup({ lat: Number(ride.pickup_lat), lng: Number(ride.pickup_lng), address: ride.pickup_address || '' });
        setActiveDropoff({ lat: Number(ride.dropoff_lat), lng: Number(ride.dropoff_lng), address: ride.dropoff_address || '' });
        setStep('active');
      } catch { /* ignore */ }
    }
    resume();
    const iv = setInterval(resume, 3000);
    return () => { cancelled = true; clearInterval(iv); };
  }, [step, driverDbId]);

  useEffect(() => {
    if (!activeRideId || step !== 'active') return;
    const iv = setInterval(async () => {
      const s = await getRideStatus(activeRideId);
      if (s.ok) setRideStatus(s.status);
      if (s.status === 'trip_completed' || s.status === 'cancelled') {
        setStep('dashboard'); setActiveRideId(null); setRideStatus('');
      }
    }, 3000);
    return () => clearInterval(iv);
  }, [activeRideId, step]);

  useEffect(() => {
    if (rideStatus !== 'driver_arrived' || !activeRideId) { setNoShowSecsLeft(null); return; }
    setNoShowSecsLeft(5 * 60);
    const iv = setInterval(() => {
      setNoShowSecsLeft(prev => {
        if (prev === null) return 5 * 60;
        if (prev <= 0) return 0;
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(iv);
  }, [rideStatus, activeRideId]);

  function applyDriverData(driver: Record<string, unknown>) {
    setCar((driver.car as string) || '');
    setCarMake((driver.car_make as string) || '');
    setCarModel((driver.car_model as string) || '');
    setCarColor((driver.car_color as string) || '');
    setCarNumber((driver.car_number as string) || '');
    setDriverName((driver.name as string) || '');
    if (typeof driver.id === 'number') setDriverDbId(driver.id);
    setCategory((driver.category as Category) || 'economy');
    if (typeof driver.is_online === 'boolean') setOnline(driver.is_online);
  }

  useEffect(() => {
    setLoadingInit(true);
    setInitError(null);
    const endpoint = `${API}/drivers/me?telegram_id=${telegramId}`;
    async function checkRegistration() {
      try {
        const r = await fetch(endpoint, { headers: authHeaders() });
        if (!r.ok) {
          if (r.status === 404) {
            // Not registered — stay on register step
            return;
          }
          setInitError({ endpoint, status: r.status });
          return;
        }
        const res = await r.json().catch(() => null);
        if (!res || !res.ok) return; // not registered
        if (res.driver.verification_status === 'approved') setStep('dashboard');
        else if (res.driver.verification_status === 'rejected') { setRejectionReason(res.driver.rejection_reason || ''); setStep('rejected'); }
        else setStep('pending');
        applyDriverData(res.driver);
      } catch {
        setInitError({ endpoint, status: 0 });
      } finally {
        setLoadingInit(false);
      }
    }
    checkRegistration();
  }, [initAttempt]); // eslint-disable-line react-hooks/exhaustive-deps

  // Poll status every 10 s while dashboard is visible (pick up bot-side Online/Offline changes)
  useEffect(() => {
    if (step !== 'dashboard') return;
    const iv = setInterval(async () => {
      const res = await fetch(`${API}/drivers/me?telegram_id=${telegramId}`, { headers: authHeaders() })
        .then(r => r.json()).catch(() => null);
      if (res?.ok && typeof res.driver?.is_online === 'boolean') setOnline(res.driver.is_online);
    }, 10000);
    return () => clearInterval(iv);
  }, [step, telegramId]);

  async function handleRegister() {
    if (!car || !carNumber) return;
    haptic('medium');
    const res = await registerDriver({ telegram_id: telegramId, name: userName, car, car_number: carNumber, category, license_number: licenseNumber }) as { ok: boolean };
    if (res.ok) {
      // check verification status
      const me = await fetch(`${API}/drivers/me?telegram_id=${telegramId}`, { headers: authHeaders() }).then(r => r.json());
      if (me.ok && me.driver.verification_status === 'approved') setStep('dashboard');
      else if (me.ok && me.driver.verification_status === 'rejected') { setRejectionReason(me.driver.rejection_reason || ''); setStep('rejected'); }
      else setStep('pending');
    }
  }

  async function toggleOnline() {
    haptic('medium');
    const next = online ? 'offline' : 'online';
    try {
      const res = await setDriverStatus(telegramId, next) as { ok: boolean; error?: string };
      if (res.ok) {
        setOnline(next === 'online');
      } else if (res.error === 'NOT_VERIFIED') {
        showNotice('Jūsu konts vēl gaida verifikāciju');
      } else {
        showNotice('Neizdevās mainīt statusu. Mēģiniet vēlreiz.');
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : '';
      if (msg.includes('NOT_VERIFIED')) showNotice('Jūsu konts vēl gaida verifikāciju');
      else showNotice('Neizdevās mainīt statusu. Mēģiniet vēlreiz.');
    }
  }

  async function handleOfferResponse(accept: boolean) {
    if (!offer) return;
    haptic(accept ? 'medium' : 'light');
    const res = await respondToOffer(offer.offerId, accept, telegramId);
    if (accept && res.ok) {
      setActiveRideId(offer.rideId);
      setRideStatus('driver_assigned');
      setActivePickup({ lat: offer.pickupLat, lng: offer.pickupLng, address: offer.pickup });
      setActiveDropoff({ lat: offer.dropoffLat, lng: offer.dropoffLng, address: offer.dropoff });
      setStep('active');
    } else {
      if (accept && !res.ok) showNotice('Pasūtījums vairs nav pieejams');
      setStep('dashboard'); // resumes pending-offers polling
    }
    setOffer(null);
  }

  async function openEarnings() {
    setStep('earnings');
    setEarningsLoad(true);
    try {
      const r = await getDriverEarnings(telegramId);
      if (r.ok) setEarnings(r);
    } finally { setEarningsLoad(false); }
  }

  async function openHistory() {
    setStep('history');
    setHistLoad(true);
    try {
      const r = await getDriverHistory(telegramId);
      if (r.ok) setHistory(r.rides);
    } finally { setHistLoad(false); }
  }

  async function handleStatusUpdate(newStatus: string) {
    if (!activeRideId) return;
    haptic('medium');
    const pos = newStatus === 'trip_completed' && driverPos ? driverPos : undefined;
    await updateRideStatus(activeRideId, newStatus, telegramId, pos);
    setRideStatus(newStatus);
  }

  async function handleNoShow() {
    if (!activeRideId) return;
    haptic('heavy');
    setNoShowLoading(true);
    try {
      const res = await reportNoShow(activeRideId, telegramId);
      if (res.ok) {
        setStep('dashboard');
        setActiveRideId(null);
        setRideStatus('');
        setActivePickup(null);
        setActiveDropoff(null);
      }
    } finally {
      setNoShowLoading(false);
    }
  }

  if (loadingInit) {
    return (
      <div className="flex items-center justify-center h-full bg-[#0f1117]">
        <div className="text-center space-y-3">
          <div className="text-4xl animate-spin">🚕</div>
          <div className="text-slate-400 text-sm">Ielādē...</div>
        </div>
      </div>
    );
  }

  if (initError) {
    return (
      <div className="flex items-center justify-center h-full bg-[#0f1117]">
        <div className="text-center space-y-4 px-8 max-w-xs">
          <div className="text-slate-400 text-sm">
            Neizdevās iegūt datus.{initError.status > 0 ? ` (HTTP ${initError.status})` : ''}
          </div>
          <div className="text-slate-600 text-xs break-all">{initError.endpoint}</div>
          <button onClick={() => setInitAttempt(a => a + 1)}
            className="bg-[#FFCC00] text-[#0f1117] font-bold py-3 px-6 rounded-2xl text-sm w-full">
            Mēģināt vēlreiz
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full bg-[#0f1117]">

      {notice && (
        <div className="fixed top-4 left-4 right-4 z-[1000] bg-[#1a1d27] border border-[#FFCC00]/40 text-white text-sm rounded-2xl px-4 py-3 shadow-lg text-center">
          {notice}
        </div>
      )}

      {/* ════ REGISTER ════ */}
      {step === 'register' && (
        <div className="flex-1 flex flex-col justify-center px-5 pb-8">
          <div className="flex flex-col items-center mb-8">
            <div className="w-20 h-20 rounded-3xl bg-[#FFCC00]/10 flex items-center justify-center text-4xl mb-4">🚕</div>
            <h1 className="text-2xl font-bold text-white">LatTaxi Vadītājs</h1>
            <p className="text-slate-400 text-sm mt-1">Reģistrējies, lai sāktu braukt</p>
          </div>

          <div className="space-y-3">
            <div className="bg-[#1a1d27] rounded-2xl px-4 py-1">
              <input
                className="w-full bg-transparent text-white placeholder-slate-500 py-3.5 text-sm outline-none"
                placeholder="Auto marka un modelis (Toyota Camry)"
                value={car}
                onChange={e => setCar(e.target.value)}
              />
            </div>
            <div className="bg-[#1a1d27] rounded-2xl px-4 py-1">
              <input
                className="w-full bg-transparent text-white placeholder-slate-500 py-3.5 text-sm outline-none uppercase tracking-widest"
                placeholder="Reģistrācijas numurs  AA·1234"
                value={carNumber}
                onChange={e => setCarNumber(e.target.value.toUpperCase())}
              />
            </div>
            <div className="bg-[#1a1d27] rounded-2xl px-4 py-1">
              <input
                className="w-full bg-transparent text-white placeholder-slate-500 py-3.5 text-sm outline-none"
                placeholder="Vadītāja apliecības numurs (nav obligāti)"
                value={licenseNumber}
                onChange={e => setLicenseNumber(e.target.value)}
              />
            </div>

            <div>
              <p className="text-slate-500 text-xs mb-2 px-1">Kategorija</p>
              <div className="flex gap-2">
                {CATS.map(c => (
                  <button key={c.id} type="button" onClick={() => setCategory(c.id)}
                    className={`flex-1 py-3 rounded-2xl text-sm font-bold border-2 transition-all ${
                      category === c.id
                        ? 'bg-[#FFCC00] border-[#FFCC00] text-[#0f1117]'
                        : 'bg-[#1a1d27] border-transparent text-slate-400 active:bg-[#252836]'
                    }`}>
                    {c.icon} {c.label}
                  </button>
                ))}
              </div>
            </div>

            <button onClick={handleRegister} disabled={!car || !carNumber}
              className="w-full bg-[#FFCC00] disabled:opacity-40 text-[#0f1117] font-bold py-4 rounded-2xl text-base mt-2 shadow-lg shadow-yellow-500/20">
              Reģistrēties →
            </button>
          </div>
        </div>
      )}

      {/* ════ PENDING ════ */}
      {step === 'pending' && (
        <div className="flex-1 flex flex-col items-center justify-center px-5 pb-8 text-center">
          <div className="w-20 h-20 rounded-3xl bg-yellow-400/10 flex items-center justify-center text-4xl mb-6">⏳</div>
          <h2 className="text-white font-bold text-xl mb-2">Gaida verifikāciju</h2>
          <p className="text-slate-400 text-sm mb-8">Jūsu pieteikums tiek izskatīts. Parasti tas aizņem līdz 24 stundām.</p>
          <div className="bg-[#1a1d27] rounded-2xl p-4 w-full text-left space-y-2">
            <div className="flex justify-between"><span className="text-slate-500 text-sm">Vārds</span><span className="text-white text-sm">{userName}</span></div>
            <div className="flex justify-between"><span className="text-slate-500 text-sm">Auto</span><span className="text-white text-sm">{car}</span></div>
            <div className="flex justify-between"><span className="text-slate-500 text-sm">Numurs</span><span className="text-white text-sm">{carNumber}</span></div>
          </div>
        </div>
      )}

      {/* ════ REJECTED ════ */}
      {step === 'rejected' && (
        <div className="flex-1 flex flex-col items-center justify-center px-5 pb-8 text-center">
          <div className="w-20 h-20 rounded-3xl bg-red-500/10 flex items-center justify-center text-4xl mb-6">❌</div>
          <h2 className="text-white font-bold text-xl mb-2">Pieteikums noraidīts</h2>
          {rejectionReason && <p className="text-red-400 text-sm mb-4 bg-red-500/10 rounded-xl px-4 py-3">{rejectionReason}</p>}
          <p className="text-slate-400 text-sm mb-8">Sazinieties ar atbalstu @LatTaxiSupportBot</p>
          <button onClick={() => setStep('register')} className="w-full bg-[#252836] text-slate-300 font-semibold py-4 rounded-2xl text-sm">
            Mēģināt vēlreiz
          </button>
        </div>
      )}

      {/* ════ DASHBOARD ════ */}
      {step === 'dashboard' && (
        <div className="flex-1 flex flex-col">
          <div className="relative">
            <MapPicker height="48vh" interactive={false} center={driverPos ?? undefined} pickupMarker={driverPos} />
            {/* GPS badge */}
            {driverPos && online && (
              <div className="absolute top-3 right-3 bg-[#0f1117]/80 backdrop-blur-sm px-3 py-1.5 rounded-full flex items-center gap-1.5">
                <div className="w-2 h-2 rounded-full bg-green-400 animate-pulse" />
                <span className="text-white text-xs font-medium">GPS</span>
              </div>
            )}
          </div>

          <div className="flex-1 bg-[#1a1d27] rounded-t-3xl -mt-5 relative z-10 px-4 pt-2 pb-6">
            <div className="flex justify-center pt-3 pb-4">
              <div className="w-10 h-1 bg-[#ffffff20] rounded-full" />
            </div>

            {/* driver info row */}
            <div className="flex items-center justify-between mb-4">
              <div>
                <p className="text-white font-bold text-base">{driverName || userName}</p>
                <p className="text-slate-500 text-xs capitalize mt-0.5">
                  {CATS.find(c => c.id === category)?.icon} {category}
                  {' · '}{car || [carMake, carModel, carColor].filter(Boolean).join(' ') || '—'}
                  {carNumber ? <span className="uppercase tracking-widest"> · {carNumber}</span> : null}
                </p>
              </div>
              <button onClick={toggleOnline}
                className={`flex items-center gap-2 px-5 py-2.5 rounded-2xl font-bold text-sm transition-all ${
                  online
                    ? 'bg-green-500 text-white shadow-lg shadow-green-500/30'
                    : 'bg-[#252836] text-slate-300'
                }`}>
                <div className={`w-2 h-2 rounded-full ${online ? 'bg-white animate-pulse' : 'bg-slate-500'}`} />
                {online ? 'Online' : 'Offline'}
              </button>
            </div>

            {online ? (
              <div className="bg-[#252836] rounded-2xl p-5 flex flex-col items-center gap-3">
                <div className="relative w-12 h-12 flex items-center justify-center">
                  <div className="absolute inset-0 rounded-full border-4 border-[#FFCC00]/20 animate-ping" />
                  <div className="absolute inset-0 rounded-full border-4 border-[#FFCC00]/40 animate-pulse" />
                  <span className="text-2xl relative z-10">📡</span>
                </div>
                <p className="text-white font-semibold">Gaida pasūtījumus...</p>
                <p className="text-slate-500 text-xs">Pasūtījums tiks paziņots automātiski</p>
                <p className="text-[#FFCC00] text-xs font-mono tabular-nums">
                  Tiešsaistē {String(Math.floor(onlineSecs / 3600)).padStart(2, '0')}:{String(Math.floor((onlineSecs % 3600) / 60)).padStart(2, '0')}:{String(onlineSecs % 60).padStart(2, '0')}
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="bg-[#252836] rounded-2xl p-5 flex flex-col items-center gap-2">
                  <span className="text-3xl">💤</span>
                  <p className="text-slate-400 text-sm text-center">Nospied <span className="text-white font-semibold">Online</span>, lai saņemtu pasūtījumus</p>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button onClick={openEarnings}
                    className="bg-[#FFCC00]/10 active:bg-[#FFCC00]/20 text-[#FFCC00] font-semibold py-3.5 rounded-2xl text-sm flex items-center justify-center gap-2">
                    💰 Ieņēmumi
                  </button>
                  <button onClick={openHistory}
                    className="bg-[#252836] active:bg-[#2f3347] text-slate-300 font-medium py-3.5 rounded-2xl text-sm flex items-center justify-center gap-2">
                    🕐 Vēsture
                  </button>
                </div>
              </div>
            )}

            {/* Stripe payouts section */}
            {stripeStatus !== null && (
              <div className="mt-3 bg-[#252836] rounded-2xl p-4">
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2">
                    <span className="text-base">💸</span>
                    <span className="text-white text-sm font-semibold">Izmaksu konts</span>
                  </div>
                  {stripeStatus.has_account && (
                    <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${stripeStatus.payouts_ready ? 'bg-green-500/15 text-green-400' : 'bg-yellow-500/15 text-yellow-300'}`}>
                      {stripeStatus.payouts_ready ? 'Aktīvs' : 'Nepabeidzts'}
                    </span>
                  )}
                </div>
                {stripeError && <p className="text-red-300 text-xs mb-2">{stripeError}</p>}
                <button
                  onClick={handleStripeOnboard}
                  disabled={stripeLoading}
                  className="w-full bg-[#1a1d27] active:bg-[#0f1117] disabled:opacity-50 text-[#FFCC00] font-semibold py-2.5 rounded-xl text-sm"
                >
                  {stripeLoading ? 'Ielādē...' : stripeStatus.has_account ? 'Pārvaldīt kontu' : 'Pievienot izmaksu kontu'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ════ OFFER ════ */}
      {step === 'offer' && offer && (
        <div className="flex-1 flex flex-col">
          <MapPicker height="42vh" pickupMarker={{ lat: offer.pickupLat, lng: offer.pickupLng }} interactive={false} />

          <div className="flex-1 bg-[#1a1d27] rounded-t-3xl -mt-5 relative z-10 px-4 pt-2 pb-8">
            <div className="flex justify-center pt-3 pb-2">
              <div className="w-10 h-1 bg-[#ffffff20] rounded-full" />
            </div>

            {/* header */}
            <div className="flex flex-col items-center py-3 gap-1">
              <div className="relative w-14 h-14 flex items-center justify-center">
                <div className="absolute inset-0 rounded-full bg-[#FFCC00]/20 animate-ping" />
                <span className="text-3xl relative z-10">📨</span>
              </div>
              <p className="text-white font-bold text-xl mt-1">Jauns pasūtījums!</p>
            </div>

            {/* route card */}
            <div className="bg-[#252836] rounded-2xl p-4 space-y-3 mb-4">
              <div className="flex items-start gap-3">
                <div className="flex flex-col items-center gap-1 pt-1">
                  <div className="w-2.5 h-2.5 rounded-full bg-[#4ade80]" />
                  <div className="w-0.5 h-5 bg-[#ffffff20]" />
                  <div className="w-2.5 h-2.5 rounded-sm bg-[#f87171]" />
                </div>
                <div className="flex-1 space-y-3">
                  <div>
                    <p className="text-slate-500 text-xs mb-0.5">Pacelšana</p>
                    <p className="text-white text-sm font-medium truncate">{offer.pickup}</p>
                  </div>
                  <div>
                    <p className="text-slate-500 text-xs mb-0.5">Galamērķis</p>
                    <p className="text-white text-sm font-medium truncate">{offer.dropoff}</p>
                  </div>
                </div>
              </div>

              <div className="h-px bg-[#ffffff08]" />

              {offer.passengerComment && (
                <>
                  <div className="flex items-start gap-2.5">
                    <span className="text-slate-500 text-sm mt-0.5">💬</span>
                    <span className="text-slate-300 text-sm italic">{offer.passengerComment}</span>
                  </div>
                  <div className="h-px bg-[#ffffff08]" />
                </>
              )}

              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="text-slate-500 text-sm">📏</span>
                  <span className="text-slate-300 text-sm">{offer.distanceKm} km</span>
                </div>
                <div className="bg-[#FFCC00]/10 px-4 py-1.5 rounded-xl">
                  <span className="text-[#FFCC00] font-extrabold text-xl">€{offer.price}</span>
                </div>
              </div>
            </div>

            {/* nav button */}
            <a
              href={`https://www.google.com/maps/dir/?api=1&destination=${offer.pickupLat},${offer.pickupLng}`}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center justify-center gap-2 w-full bg-blue-500/15 border border-blue-500/30 text-blue-300 font-semibold py-3 rounded-2xl text-sm mb-3"
            >
              🗺 Navigēt uz pasažieri
            </a>

            {/* action buttons */}
            <div className="flex gap-3">
              <button onClick={() => handleOfferResponse(false)}
                className="flex-1 bg-[#252836] active:bg-[#2f3347] border border-red-500/30 text-red-400 font-bold py-4 rounded-2xl text-sm">
                ✕ Noraidīt
              </button>
              <button onClick={() => handleOfferResponse(true)}
                className="flex-[2] bg-[#FFCC00] active:brightness-90 text-[#0f1117] font-bold py-4 rounded-2xl text-base shadow-lg shadow-yellow-500/20">
                ✓ Pieņemt
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ════ ACTIVE RIDE ════ */}
      {step === 'active' && (
        <div className="flex-1 flex flex-col">
          <MapPicker height="42vh" interactive={false} center={driverPos ?? undefined} pickupMarker={driverPos} />

          <div className="flex-1 bg-[#1a1d27] rounded-t-3xl -mt-5 relative z-10 px-4 pt-2 pb-8 overflow-y-auto">
            <div className="flex justify-center pt-3 pb-3">
              <div className="w-10 h-1 bg-[#ffffff20] rounded-full" />
            </div>

            {/* ride header */}
            <div className="flex items-center justify-between mb-4">
              <div>
                <p className="text-slate-500 text-xs">Brauciens</p>
                <p className="text-white font-bold text-lg">#{activeRideId}</p>
              </div>
              <ActiveStatusChip status={rideStatus} />
            </div>

            {/* status steps */}
            <div className="bg-[#252836] rounded-2xl p-4 mb-4">
              <div className="flex items-center gap-3">
                {[
                  { key: 'driver_assigned', label: 'Dodas', icon: '🚗' },
                  { key: 'driver_arrived',  label: 'Ieradies', icon: '📍' },
                  { key: 'trip_started',    label: 'Brauciens', icon: '▶️' },
                ].map((s, i, arr) => {
                  const statuses = ['driver_assigned','driver_arrived','trip_started','trip_completed'];
                  const currentIdx = statuses.indexOf(rideStatus);
                  const stepIdx = statuses.indexOf(s.key);
                  const done    = currentIdx > stepIdx;
                  const active  = currentIdx === stepIdx;
                  return (
                    <div key={s.key} className="flex-1 flex flex-col items-center gap-1">
                      <div className={`w-10 h-10 rounded-2xl flex items-center justify-center text-xl transition-all ${
                        active ? 'bg-[#FFCC00] scale-110' : done ? 'bg-green-500/20' : 'bg-[#1a1d27]'
                      }`}>
                        {done ? '✓' : s.icon}
                      </div>
                      <span className={`text-xs ${active ? 'text-[#FFCC00] font-bold' : done ? 'text-green-400' : 'text-slate-600'}`}>
                        {s.label}
                      </span>
                      {i < arr.length - 1 && (
                        <div className={`hidden`} />
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* navigation */}
            {activePickup && rideStatus === 'driver_assigned' && (
              <a href={`https://www.google.com/maps/dir/?api=1&destination=${activePickup.lat},${activePickup.lng}`}
                target="_blank" rel="noopener noreferrer"
                className="flex items-center justify-center gap-2 w-full bg-blue-500/15 border border-blue-500/30 text-blue-300 font-semibold py-3 rounded-2xl text-sm mb-2">
                🗺 Navigēt uz pasažieri
              </a>
            )}
            {activeDropoff && rideStatus === 'trip_started' && (
              <a href={`https://www.google.com/maps/dir/?api=1&destination=${activeDropoff.lat},${activeDropoff.lng}`}
                target="_blank" rel="noopener noreferrer"
                className="flex items-center justify-center gap-2 w-full bg-blue-500/15 border border-blue-500/30 text-blue-300 font-semibold py-3 rounded-2xl text-sm mb-2">
                🗺 Navigēt uz galamērķi
              </a>
            )}

            {/* No-show button — appears after 5 min wait */}
            {rideStatus === 'driver_arrived' && noShowSecsLeft !== null && (
              <div className={`rounded-2xl p-3 mb-2 ${noShowSecsLeft > 0 ? 'bg-[#252836]' : 'bg-red-500/15 border border-red-500/30'}`}>
                {noShowSecsLeft > 0 ? (
                  <div className="flex items-center justify-between">
                    <span className="text-slate-400 text-sm">Pasažieris neieradās?</span>
                    <span className="text-[#FFCC00] font-bold text-sm">
                      {Math.floor(noShowSecsLeft / 60)}:{String(noShowSecsLeft % 60).padStart(2, '0')}
                    </span>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <p className="text-red-400 text-sm font-semibold text-center">Pasažieris neieradās 5 min laikā</p>
                    <button
                      onClick={handleNoShow}
                      disabled={noShowLoading}
                      className="w-full bg-red-500 active:bg-red-600 disabled:opacity-50 text-white font-bold py-3 rounded-xl text-sm"
                    >
                      {noShowLoading ? '...' : '❌ Pasažieris neieradās — atcelt'}
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* action buttons */}
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => handleStatusUpdate('driver_arrived')}
                  disabled={rideStatus === 'driver_arrived' || rideStatus === 'trip_started'}
                  className="bg-blue-500/15 active:bg-blue-500/25 border border-blue-500/30 disabled:opacity-30 text-blue-300 font-bold py-4 rounded-2xl text-sm"
                >
                  📍 Ieradies
                </button>
                <button
                  type="button"
                  onClick={() => handleStatusUpdate('trip_started')}
                  disabled={rideStatus !== 'driver_arrived'}
                  className="bg-green-500/15 active:bg-green-500/25 border border-green-500/30 disabled:opacity-30 text-green-300 font-bold py-4 rounded-2xl text-sm"
                >
                  ▶️ Sākt
                </button>
              </div>
              <button
                type="button"
                onClick={() => handleStatusUpdate('trip_completed')}
                disabled={rideStatus !== 'trip_started'}
                className="w-full bg-[#FFCC00] active:brightness-90 disabled:opacity-30 text-[#0f1117] font-bold py-4 rounded-2xl text-base shadow-lg shadow-yellow-500/20"
              >
                🏁 Pabeigt braucienu
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ════ EARNINGS ════ */}
      {step === 'earnings' && (
        <div className="flex-1 flex flex-col bg-[#1a1d27]">
          <div className="px-4 pt-6 pb-4 flex items-center justify-between">
            <p className="text-white font-bold text-lg">Ieņēmumi</p>
            <button onClick={() => setStep('dashboard')}
              className="bg-[#252836] px-3 py-1.5 rounded-full text-slate-400 text-xs">
              ✕ Aizvērt
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-4 pb-8 space-y-4">
            {earningsLoading && (
              <div className="space-y-3">
                {[1,2,3].map(i => <div key={i} className="h-24 bg-[#252836] rounded-2xl animate-pulse" />)}
              </div>
            )}

            {!earningsLoading && earnings && (
              <>
                {/* Today */}
                <div className="bg-[#252836] rounded-2xl p-5">
                  <p className="text-slate-400 text-xs mb-3 uppercase tracking-widest">Šodien</p>
                  <div className="flex items-end justify-between">
                    <div>
                      <p className="text-[#FFCC00] font-extrabold text-4xl">€{earnings.today}</p>
                      {Number(earnings.tips_today) > 0 && (
                        <p className="text-green-400 text-sm mt-1">+€{earnings.tips_today} dzeramnauда</p>
                      )}
                    </div>
                    <div className="text-right">
                      <p className="text-white font-bold text-2xl">{earnings.rides_today}</p>
                      <p className="text-slate-500 text-xs">braucieni</p>
                    </div>
                  </div>
                </div>

                {/* Week & Month */}
                <div className="grid grid-cols-2 gap-3">
                  <div className="bg-[#252836] rounded-2xl p-4">
                    <p className="text-slate-400 text-xs mb-2 uppercase tracking-widest">Nedēļa</p>
                    <p className="text-white font-bold text-2xl">€{earnings.week}</p>
                    <p className="text-slate-500 text-xs mt-1">{earnings.rides_week} braucieni</p>
                  </div>
                  <div className="bg-[#252836] rounded-2xl p-4">
                    <p className="text-slate-400 text-xs mb-2 uppercase tracking-widest">Mēnesis</p>
                    <p className="text-white font-bold text-2xl">€{earnings.month}</p>
                  </div>
                </div>

                {/* avg */}
                {earnings.rides_week > 0 && (
                  <div className="bg-[#252836] rounded-2xl p-4 flex items-center justify-between">
                    <span className="text-slate-400 text-sm">Vid. par braucienu (nedēļa)</span>
                    <span className="text-[#FFCC00] font-bold text-base">
                      €{(Number(earnings.week) / earnings.rides_week).toFixed(2)}
                    </span>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* ════ HISTORY ════ */}
      {step === 'history' && (
        <div className="flex-1 flex flex-col bg-[#1a1d27]">
          <div className="px-4 pt-6 pb-4 flex items-center justify-between">
            <p className="text-white font-bold text-lg">Vēsture</p>
            <button onClick={() => setStep('dashboard')}
              className="bg-[#252836] px-3 py-1.5 rounded-full text-slate-400 text-xs">
              ✕ Aizvērt
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-4 pb-8 space-y-3">
            {histLoading && (
              <div className="space-y-3">
                {[1,2,3].map(i => <div key={i} className="h-28 bg-[#252836] rounded-2xl animate-pulse" />)}
              </div>
            )}
            {!histLoading && history.length === 0 && (
              <div className="flex flex-col items-center py-16 gap-3 text-slate-500">
                <span className="text-4xl">🗂</span>
                <span className="text-sm">Nav braucienu vēstures</span>
              </div>
            )}
            {history.map(r => {
              const price = Number(r.final_price ?? r.estimated_price ?? 0);
              const tip   = Number(r.tip_amount ?? 0);
              return (
                <div key={r.id} className="bg-[#252836] rounded-2xl p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 text-xs">
                      {new Date(r.created_at).toLocaleDateString('lv-LV', { day:'numeric', month:'short' })}
                    </span>
                    <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${
                      r.status === 'trip_completed'
                        ? 'text-green-400 bg-green-500/10'
                        : 'text-red-400 bg-red-500/10'
                    }`}>
                      {r.status === 'trip_completed' ? '✓ Pabeigts' : '✕ Atcelts'}
                    </span>
                  </div>
                  <div className="space-y-1.5">
                    <div className="flex items-start gap-2.5">
                      <div className="w-2 h-2 rounded-full bg-[#4ade80] mt-1.5 flex-shrink-0" />
                      <span className="text-slate-300 text-sm truncate">{r.pickup_address || '—'}</span>
                    </div>
                    <div className="flex items-start gap-2.5">
                      <div className="w-2 h-2 rounded-sm bg-[#f87171] mt-1.5 flex-shrink-0" />
                      <span className="text-slate-300 text-sm truncate">{r.dropoff_address || '—'}</span>
                    </div>
                  </div>
                  <div className="flex items-center justify-between pt-1 border-t border-[#ffffff08]">
                    <div>
                      {r.passenger_rating != null && (
                        <span className="text-xs text-slate-500">
                          {'★'.repeat(r.passenger_rating)} pasažieris
                        </span>
                      )}
                    </div>
                    <div className="text-right">
                      <p className="text-[#FFCC00] font-bold text-base">€{price.toFixed(2)}</p>
                      {tip > 0 && <p className="text-green-400 text-xs">+€{tip.toFixed(2)} dzer.</p>}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

    </div>
  );
}

function ActiveStatusChip({ status }: { status: string }) {
  const map: Record<string, { label: string; cls: string; dot: string }> = {
    driver_assigned: { label: 'Dodas',    cls: 'bg-blue-500/15 text-blue-300',  dot: 'bg-blue-400' },
    driver_arrived:  { label: 'Ieradies', cls: 'bg-green-500/15 text-green-300', dot: 'bg-green-400' },
    trip_started:    { label: 'Brauciens', cls: 'bg-[#FFCC00]/15 text-[#FFCC00]', dot: 'bg-[#FFCC00]' },
    trip_completed:  { label: 'Pabeigts', cls: 'bg-slate-500/15 text-slate-300',  dot: 'bg-slate-400' },
  };
  const s = map[status] ?? { label: status, cls: 'bg-[#252836] text-slate-300', dot: 'bg-slate-500' };
  return (
    <div className={`flex items-center gap-2 px-3 py-1.5 rounded-full ${s.cls}`}>
      <div className={`w-2 h-2 rounded-full animate-pulse ${s.dot}`} />
      <span className="text-sm font-semibold">{s.label}</span>
    </div>
  );
}

export default function DriverApp(props: Props) {
  return (
    <DriverErrorBoundary>
      <DriverAppInner {...props} />
    </DriverErrorBoundary>
  );
}
