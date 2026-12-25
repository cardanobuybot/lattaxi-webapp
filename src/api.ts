const API = import.meta.env.VITE_API_URL ?? 'https://api.telegramtaxi.eu';

export type Category = 'economy' | 'comfort' | 'xl';

export interface QuoteResult {
  distanceMeters: number;
  durationSeconds: number;
  encodedPolyline: string;
  prices: Record<Category, number>;
}

export interface Ride {
  id: number;
  status: string;
  category: Category;
  pickup_address: string;
  dropoff_address: string;
  estimated_price: string;
  scheduled_at: string | null;
  share_token: string | null;
  driver_id: number | null;
  passenger_rating: number | null;
  tip_amount: string;
  route_distance_meters: number | null;
  route_duration_seconds: number | null;
}

export interface RideStatus {
  status: string;
  driver_location: { lat: number; lng: number } | null;
  driver_eta_minutes: number | null;
  driver?: {
    id: number;
    name: string;
    car: string;
    car_number: string;
    rating: number;
    category: string;
  };
}

export interface User {
  id: number;
  telegram_id: string;
  role: string;
}

export function authHeaders(): Record<string, string> {
  return { 'x-telegram-init-data': window.Telegram?.WebApp?.initData || '' };
}

async function handleResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const data = await res.json();
      if (data?.error) message = data.error;
    } catch { /* keep default message */ }
    throw new Error(message);
  }
  return res.json();
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  });
  return handleResponse<T>(res);
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, { headers: authHeaders() });
  return handleResponse<T>(res);
}

export async function registerUser(telegramId: number, name: string) {
  return post<{ ok: boolean; user: User }>('/users/register', {
    telegram_id: telegramId,
    name,
    phone: null,
  });
}

export async function getQuote(
  pickup: { lat: number; lng: number },
  destination: { lat: number; lng: number }
): Promise<{ ok: boolean; quote: QuoteResult }> {
  return post('/routes/quote', { pickup, destination });
}

export async function requestRide(params: {
  passenger_user_id: number;
  pickup_address: string;
  dropoff_address: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  category: Category;
  estimated_price?: number;
  route_distance_meters?: number;
  route_duration_seconds?: number;
  route_polyline?: string;
  scheduled_at?: string;
  passenger_comment?: string;
}): Promise<{ ok: boolean; ride: Ride; share_url?: string; error?: string }> {
  return post('/rides/request', params);
}

export async function getRideStatus(rideId: number): Promise<{ ok: boolean } & RideStatus> {
  const data = await get<{
    ok: boolean;
    ride: { status: string };
    driver: RideStatus['driver'] | null;
    driver_location: RideStatus['driver_location'];
    driver_eta_minutes: number | null;
  }>(`/rides/status?ride_id=${rideId}`);
  return {
    ok: data.ok,
    status: data.ride.status,
    driver_location: data.driver_location,
    driver_eta_minutes: data.driver_eta_minutes,
    driver: data.driver ?? undefined,
  };
}

export async function getNearestDriverEta(lat: number, lng: number): Promise<{
  ok: boolean; online_drivers: number; nearest_eta_minutes: number | null;
}> {
  return get(`/rides/nearest-driver-eta?lat=${lat}&lng=${lng}`);
}

export async function fetchDriverPhoto(driverId: number): Promise<string | null> {
  try {
    const res = await fetch(`${API}/drivers/photo?driver_id=${driverId}`, { headers: authHeaders() });
    if (!res.ok) return null;
    return URL.createObjectURL(await res.blob());
  } catch {
    return null;
  }
}

export async function getCancelPolicy(rideId: number): Promise<{
  ok: boolean; can_cancel: boolean; fee: number; reason: string; free_seconds_left?: number;
}> {
  return get(`/rides/cancel-policy?ride_id=${rideId}`);
}

export async function cancelRide(rideId: number, userId: number, acceptFee = false) {
  return post<{ ok: boolean; fee_charged?: number; error?: string }>(
    '/rides/cancel',
    { ride_id: rideId, user_id: userId, accept_fee: acceptFee }
  );
}

export async function rateRide(params: {
  ride_id: number;
  passenger_user_id: number;
  rating: number;
  tip_amount?: number;
}) {
  return post('/rides/rate', params);
}

export async function registerDriver(params: {
  telegram_id: number;
  name: string;
  car: string;
  car_number: string;
  category?: Category;
  license_number?: string;
}) {
  return post('/drivers/register', params);
}

export async function setDriverStatus(telegramId: number, status: 'online' | 'offline') {
  return post(`/drivers/${telegramId}/status`, { status });
}

export interface RideHistoryItem {
  id: number;
  status: string;
  pickup_address: string;
  dropoff_address: string;
  estimated_price: string;
  final_price: string | null;
  created_at: string;
  passenger_rating: number | null;
  tip_amount: string;
  route_distance_meters: number | null;
  driver_name?: string;
  driver_car?: string;
  driver_car_number?: string;
  driver_rating?: number;
}

export async function getPassengerHistory(passengerUserId: number, offset = 0) {
  return get<{ ok: boolean; rides: RideHistoryItem[]; total: number }>(
    `/rides/history/passenger?passenger_user_id=${passengerUserId}&offset=${offset}`
  );
}

export async function getDriverEarnings(telegramId: number) {
  return get<{
    ok: boolean;
    today: string; week: string; month: string;
    rides_today: number; rides_week: number; tips_today: string;
  }>(`/drivers/earnings?telegram_id=${telegramId}`);
}

export async function getDriverHistory(telegramId: number, offset = 0) {
  return get<{ ok: boolean; rides: RideHistoryItem[]; total: number }>(
    `/rides/history/driver?telegram_id=${telegramId}&offset=${offset}`
  );
}

export async function reportNoShow(rideId: number, driverTelegramId: number) {
  return post<{ ok: boolean; fee_charged?: number; driver_payout?: number; error?: string; seconds_left?: number }>(
    `/rides/${rideId}/no-show`,
    { driver_telegram_id: driverTelegramId }
  );
}

export async function getWaitFeeStatus(rideId: number): Promise<{ wait_minutes: number; wait_fee: number; free_minutes_left: number }> {
  return get(`/rides/${rideId}/wait-status`);
}

export interface PaymentIntentResult {
  ok: boolean;
  payment_intent_id: string;
  client_secret: string;
  publishable_key: string | null;
  amount: number;
  currency: string;
  status: string;
  error?: string;
}

export async function createPaymentIntent(rideId: number): Promise<PaymentIntentResult> {
  const res = await fetch(`${API}/rides/payment-intent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ ride_id: rideId }),
  });
  return res.json();
}

export async function getPaymentStatus(rideId: number): Promise<{ ok: boolean; payment_status: string; authorized_amount_cents: number | null; pi_status: string | null }> {
  const res = await fetch(`${API}/rides/payment-status?ride_id=${rideId}`, { headers: authHeaders() });
  return res.json();
}

export interface PaymentClientLogPayload {
  stage?: string | null;
  error_type?: string | null;
  error_code?: string | null;
  decline_code?: string | null;
  pi_status?: string | null;
}

export async function postPaymentClientLog(rideId: number, payload: PaymentClientLogPayload): Promise<void> {
  try {
    await fetch(`${API}/rides/${rideId}/payment-client-log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(payload),
    });
  } catch {
    // diagnostics only — never throw
  }
}

export async function createPaymentCheckout(rideId: number): Promise<{ ok: boolean; url?: string; session_id?: string; error?: string; pi_status?: string }> {
  const res = await fetch(`${API}/rides/payment-checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ ride_id: rideId }),
  });
  return res.json();
}

export interface StripeDriverStatus {
  ok: boolean;
  has_account: boolean;
  payouts_ready: boolean;
  details_submitted?: boolean;
  transfers_capability?: string;
  error?: string;
}

export async function getStripeDriverStatus(): Promise<StripeDriverStatus> {
  const res = await fetch(`${API}/drivers/stripe/status`, { headers: authHeaders() });
  return res.json();
}

export async function createStripeOnboardLink(): Promise<{ ok: boolean; url?: string; error?: string }> {
  const res = await fetch(`${API}/drivers/stripe/onboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({}),
  });
  return res.json();
}
