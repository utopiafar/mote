import { moteText } from '@mote/shared/i18n';
import type { ClimateActivityCategory, ClimateWeather, ClimateYearResponse } from '@mote/shared/climate-map';

export function weatherName(weather: ClimateWeather): string {
  switch (weather) {
    case 'flow': return moteText('澄晴');
    case 'bright': return moteText('暖阳');
    case 'calm': return moteText('轻雾');
    case 'steady': return moteText('平稳日常');
    case 'tense': return moteText('雷雨');
    case 'drained': return moteText('微雨');
    case 'blank': return moteText('静夜');
  }
}

export function weatherMood(weather: ClimateWeather): string {
  switch (weather) {
    case 'flow': return moteText('心流');
    case 'bright': return moteText('明朗');
    case 'calm': return moteText('松弛');
    case 'steady': return moteText('平稳');
    case 'tense': return moteText('紧绷');
    case 'drained': return moteText('倦怠');
    case 'blank': return moteText('留白');
  }
}

export function weatherDescription(weather: ClimateWeather): string {
  switch (weather) {
    case 'flow': return moteText('专注沉浸，推进顺畅');
    case 'bright': return moteText('轻松欣喜，有收获感');
    case 'calm': return moteText('节奏舒缓，安静充电');
    case 'steady': return moteText('按部就班，日常推进');
    case 'tense': return moteText('日程密集，负载偏高');
    case 'drained': return moteText('精力偏低，适合休整');
    case 'blank': return moteText('当日无记录，保持留白');
  }
}

export function activityCategoryLabel(category: ClimateActivityCategory): string {
  switch (category) {
    case 'create': return moteText('深度创造');
    case 'collab': return moteText('会议沟通');
    case 'life': return moteText('生活充电');
    case 'chores': return moteText('琐事推进');
  }
}

export function evidenceKindLabel(kind: string): string {
  switch (kind) {
    case 'note': return moteText('笔记');
    case 'calendar': return moteText('日程');
    case 'recording': return moteText('录音');
    case 'file': return moteText('文件');
    case 'chat': return moteText('聊天');
    case 'memory': return moteText('记忆');
    case 'screen': return moteText('屏幕画面');
    default: return moteText('记录');
  }
}

export function weatherColorHex(weather: ClimateWeather, dark: boolean): string {
  const palette: Record<ClimateWeather, { dark: string; light: string }> = {
    flow: { dark: '#b7a1f0', light: '#7452bf' },
    bright: { dark: '#e8bd7a', light: '#b57a25' },
    calm: { dark: '#86c9a2', light: '#337b53' },
    steady: { dark: '#94b3c8', light: '#4a6f88' },
    tense: { dark: '#ea9890', light: '#b84c42' },
    drained: { dark: '#af9bb2', light: '#6d5770' },
    blank: { dark: '#8a857e', light: '#8a857e' },
  };
  return palette[weather][dark ? 'dark' : 'light'];
}

export function WeatherGlyph({ weather, size = 28 }: { weather: ClimateWeather; size?: number }) {
  const stroke = `var(--cm-w-${weather})`;
  const stroke2 = `var(--cm-w2-${weather})`;
  if (weather === 'flow') {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <circle cx="13" cy="11.5" r="4.8" fill={stroke} fillOpacity="0.26" stroke={stroke} strokeWidth="1.6" />
        <path d="M13 3.8v2M13 17.2v1.8M5.2 11.5h2M18.8 11.5h2M7.6 6.1l1.4 1.4M17 15.5l1.4 1.4" stroke={stroke} strokeWidth="1.35" strokeLinecap="round" />
        <path d="M8.5 22.8h14a3 3 0 1 0-2.4-4.8M6.5 26.5h11.5" stroke={stroke2} strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    );
  }
  if (weather === 'bright') {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <circle cx="16" cy="16" r="8.5" fill={stroke} fillOpacity="0.14" />
        <circle cx="16" cy="16" r="5.6" fill={stroke} fillOpacity="0.34" stroke={stroke} strokeWidth="1.6" />
        <path d="M16 4.5v2.8M16 24.7v2.8M4.5 16h2.8M24.7 16h2.8M7.9 7.9l2 2M22.1 22.1l2 2M24.1 7.9l-2 2M9.9 22.1l-2 2" stroke={stroke} strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }
  if (weather === 'calm') {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <path d="M9.5 18h13a3.8 3.8 0 0 0 .7-7.5A5.3 5.3 0 0 0 12.6 9a4.4 4.4 0 0 0-3.1 9z" fill={stroke} fillOpacity="0.24" stroke={stroke} strokeWidth="1.5" />
        <path d="M7.5 22.5h17M10.5 26h11" stroke={stroke2} strokeWidth="1.5" strokeLinecap="round" opacity="0.82" />
      </svg>
    );
  }
  if (weather === 'steady') {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <path d="M10 21.5h12.5a3.9 3.9 0 0 0 .8-7.7A5.4 5.4 0 0 0 12.8 12a4.4 4.4 0 0 0-2.8 9.5z" fill={stroke} fillOpacity="0.22" stroke={stroke} strokeWidth="1.5" />
        <path d="M7.5 16.8h4.5" stroke={stroke2} strokeWidth="1.4" strokeLinecap="round" opacity="0.75" />
      </svg>
    );
  }
  if (weather === 'tense') {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <path d="M9.5 19h13a3.9 3.9 0 0 0 .7-7.7A5.4 5.4 0 0 0 12.6 9.8a4.4 4.4 0 0 0-3.1 9.2z" fill={stroke} fillOpacity="0.24" stroke={stroke} strokeWidth="1.5" />
        <path d="M16.8 17.5l-2.6 5.2h3.1l-2.1 4.8" stroke={stroke} strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (weather === 'drained') {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <path d="M9.5 18h13a3.8 3.8 0 0 0 .7-7.5A5.2 5.2 0 0 0 12.6 9.2a4.3 4.3 0 0 0-3.1 8.8z" fill={stroke} fillOpacity="0.22" stroke={stroke} strokeWidth="1.5" />
        <path d="M11.8 22l-1 3.2M16.4 22l-1 3.2M21 22l-1 3.2" stroke={stroke2} strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <path d="M20.2 19.2A6.5 6.5 0 0 1 13 9.5a6.5 6.5 0 1 0 9.6 8.5 6.2 6.2 0 0 1-2.4 1.2z" stroke="var(--mote-muted)" strokeWidth="1.4" strokeDasharray="2.4 2.4" opacity="0.65" />
      <circle cx="22.5" cy="9.5" r="1.1" fill="var(--mote-muted)" opacity="0.5" />
    </svg>
  );
}

/** Export the 365-day annual climate postcard as a local PNG file. */
export function downloadPostcardPng(yearData: ClimateYearResponse, title: string, statsLine: string): boolean {
  if (typeof document === 'undefined') return false;
  const dark = document.documentElement.dataset.colorScheme === 'dark';
  const width = 1280;
  const height = 560;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;

  ctx.fillStyle = dark ? '#1c1b1a' : '#f7f5f1';
  ctx.fillRect(0, 0, width, height);

  const grad = ctx.createLinearGradient(0, 0, width, height);
  grad.addColorStop(0, dark ? 'rgba(183,161,240,0.16)' : 'rgba(116,82,191,0.12)');
  grad.addColorStop(0.55, dark ? 'rgba(232,189,122,0.08)' : 'rgba(181,122,37,0.07)');
  grad.addColorStop(1, dark ? 'rgba(134,201,162,0.12)' : 'rgba(51,123,83,0.10)');
  ctx.fillStyle = grad;
  ctx.fillRect(32, 32, width - 64, height - 64);

  ctx.strokeStyle = dark ? '#3b3834' : '#d8d1c6';
  ctx.lineWidth = 2;
  ctx.strokeRect(32, 32, width - 64, height - 64);

  ctx.fillStyle = dark ? '#aba7a1' : '#777066';
  ctx.font = '600 18px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  ctx.fillText('MOTE · CLIMATE MAP', 72, 92);

  ctx.fillStyle = dark ? '#edebe8' : '#2d2a26';
  ctx.font = '600 38px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  ctx.fillText(title, 72, 148);

  ctx.fillStyle = dark ? '#aba7a1' : '#777066';
  ctx.font = '400 20px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  ctx.fillText(statsLine, 72, 188);

  // 365-day continuous filmstrip bar
  const stripX = 72;
  const stripY = 236;
  const stripW = width - 144;
  const stripH = 196;
  ctx.fillStyle = dark ? '#232220' : '#fffdfa';
  ctx.fillRect(stripX - 8, stripY - 8, stripW + 16, stripH + 16);
  ctx.strokeStyle = dark ? '#3b3834' : '#d8d1c6';
  ctx.strokeRect(stripX - 8, stripY - 8, stripW + 16, stripH + 16);

  const days = yearData.days;
  const step = stripW / Math.max(1, days.length);
  for (let i = 0; i < days.length; i++) {
    const day = days[i]!;
    const future = day.date > yearData.today;
    const empty = future || day.weather === 'blank';
    ctx.fillStyle = empty ? (dark ? 'rgba(138,133,126,0.22)' : 'rgba(138,133,126,0.18)') : weatherColorHex(day.weather, dark);
    ctx.globalAlpha = empty ? 1 : 0.9;
    ctx.fillRect(stripX + i * step, stripY, Math.max(1, step - 0.6), stripH);
  }
  ctx.globalAlpha = 1;

  ctx.fillStyle = dark ? '#aba7a1' : '#777066';
  ctx.font = '400 18px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  ctx.fillText(`${yearData.year}-01`, stripX, stripY + stripH + 44);
  const endLabel = `${yearData.year}-12`;
  const endW = ctx.measureText(endLabel).width;
  ctx.fillText(endLabel, stripX + stripW - endW, stripY + stripH + 44);

  const url = canvas.toDataURL('image/png');
  const link = document.createElement('a');
  link.href = url;
  link.download = `mote-climate-${yearData.year}.png`;
  link.click();
  return true;
}
