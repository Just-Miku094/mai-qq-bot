import { HOUR } from '../foundation.mjs';

// Open-Meteo's free, non-commercial endpoint. No coordinates or URLs from chat.
const WEATHER = 'https://api.open-meteo.com/v1/forecast?' + new URLSearchParams({
  latitude: '35.30', longitude: '139.48', timezone: 'Asia/Tokyo', timeformat: 'unixtime',
  current: 'temperature_2m,weather_code,wind_speed_10m,is_day',
  temperature_unit: 'celsius', wind_speed_unit: 'ms', forecast_days: '1'
});
const CODES = new Set([0,1,2,3,45,48,51,53,55,56,57,61,63,65,66,67,71,73,75,77,80,81,82,85,86,95,96,99]);
const EMPTY = Object.freeze({status:'unavailable', at:null, code:null, temperature:null, wind:null, isDay:null});
const MAX_BYTES = 16_384;
const REFRESH = HOUR / 2;
const within = (value,low,high) => Number.isFinite(value) && value >= low && value <= high;

export function weatherAt(value, now) {
  if (!['fresh','stale'].includes(value?.status)) return EMPTY;
  const {at,code,temperature,wind,isDay} = value;
  if (!Number.isSafeInteger(at) || at < 0 || now < at || now - at >= 3*HOUR ||
      !CODES.has(code) || !within(temperature,-60,60) || !within(wind,0,120) ||
      typeof isDay !== 'boolean') return EMPTY;
  const status = now - at >= HOUR ? 'stale' : value.status;
  return Object.freeze({status,at,code,temperature,wind,isDay});
}

async function readCurrent(response, now) {
  if (Number(response.headers.get('content-length')) > MAX_BYTES ||
      !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type'))) return EMPTY;
  const decoder = new TextDecoder('utf-8',{fatal:true});
  let size = 0, json = '';
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) return EMPTY;
    json += decoder.decode(chunk,{stream:true});
  }
  const {current:c, current_units:u} = JSON.parse(json + decoder.decode());
  if (!Number.isSafeInteger(c?.time) || ![0,1].includes(c.is_day) ||
      u?.temperature_2m !== '°C' || u.wind_speed_10m !== 'm/s') return EMPTY;
  return weatherAt({status:'fresh', at:c.time*1000, code:c.weather_code,
    temperature:c.temperature_2m, wind:c.wind_speed_10m, isDay:c.is_day===1}, now);
}

function delay(header, at) {
  if (!header) return REFRESH;
  const ms = /^\d+$/.test(header) ? Number(header)*1000 : Date.parse(header)-at;
  return Number.isSafeInteger(ms) ? Math.max(REFRESH,ms) : REFRESH;
}

export function createEnoshimaWeather({fetchImpl, now=Date.now, timeoutMs=4000}={}) {
  if (!Number.isInteger(timeoutMs) || !within(timeoutMs,1,30_000)) throw new RangeError('Invalid weather timeout');
  let cached = EMPTY, next = -1, pending;
  async function refresh(at) {
    const controller = new AbortController();
    const task = async () => {
      const response = await fetchImpl(WEATHER, {
        method:'GET', signal:controller.signal, redirect:'error', credentials:'omit',
        headers:{accept:'application/json'}
      });
      if (response.status !== 200) return {wait:delay(response.headers.get('retry-after'),at)};
      return {sample:await readCurrent(response,at)};
    };
    let timer;
    try {
      const expiry = new Promise(resolve => { timer = setTimeout(()=>resolve({}),timeoutMs); });
      const {sample, wait} = await Promise.race([task(),expiry]);
      if (wait) next = at + wait;
      if (sample?.status === 'fresh') return cached = sample;
    } catch {
      // Network or parse errors never reach the cabin or its event stream.
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    return cached = weatherAt({...cached,status:'stale'},at);
  }
  return async function getWeather() {
    if (typeof fetchImpl !== 'function') return EMPTY;
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0) return EMPTY;
    if (pending) return pending;
    if (at < next) return weatherAt(cached,at);
    next = at + REFRESH;
    pending = refresh(at).finally(()=>{ pending = undefined; });
    return pending;
  };
}
