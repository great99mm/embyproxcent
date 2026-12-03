import { useMemo, useState } from 'react';
import type { DashboardHeatmapResponse } from '../types/api';

interface HoverInfo {
  day: string;
  hour: number;
  plays: number;
}

const HOURS = Array.from({ length: 24 }, (_, i) => i);

/**
 * 近 7 天 × 24 小时播放热力图。
 * 使用色阶展示各时段观影热度，悬停或点击方格实时展示具体日期、时段与播放次数。
 */
export function PlaybackHeatmap({ data }: { data: DashboardHeatmapResponse | null }) {
  const [hovered, setHovered] = useState<HoverInfo | null>(null);

  const { days, cellMap, maxPlays } = useMemo(() => {
    const map = new Map<string, number>();
    let max = 0;

    if (data?.cells) {
      for (const cell of data.cells) {
        const key = `${cell.day}_${cell.hour}`;
        const val = Number(cell.plays ?? 0);
        map.set(key, val);
        if (val > max) max = val;
      }
    }

    let dayList = data?.days?.length ? data.days : [];
    if (dayList.length === 0) {
      const today = new Date();
      dayList = Array.from({ length: 7 }, (_, i) => {
        const d = new Date(today);
        d.setDate(today.getDate() - (6 - i));
        return d.toISOString().slice(0, 10);
      });
    }

    return { days: dayList.slice(-7), cellMap: map, maxPlays: max };
  }, [data]);

  const getCellStyle = (plays: number): string => {
    if (plays <= 0 || maxPlays <= 0) {
      return 'bg-subtle border-transparent';
    }
    const ratio = plays / maxPlays;
    if (ratio < 0.25) return 'bg-accent/22 border-accent/20';
    if (ratio < 0.5) return 'bg-accent/45 border-accent/35';
    if (ratio < 0.75) return 'bg-accent/70 border-accent/50';
    return 'bg-accent border-accent';
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="text-ink-secondary">
          {hovered ? (
            <span>
              <span className="font-medium text-ink">{hovered.day}</span>{' '}
              <span className="tabular-nums text-ink-muted">
                {String(hovered.hour).padStart(2, '0')}:00 -{' '}
                {String(hovered.hour).padStart(2, '0')}:59
              </span>
              ：
              <span className="font-semibold tabular-nums text-accent">
                {hovered.plays} 次播放
              </span>
            </span>
          ) : (
            <span>悬停或轻触任意时段方格查看详细播放次数</span>
          )}
        </div>
        <div className="flex items-center gap-1.5 text-[11px] text-ink-muted">
          <span>低</span>
          <span className="h-3 w-3 rounded-[4px] bg-subtle" />
          <span className="h-3 w-3 rounded-[4px] bg-accent/25" />
          <span className="h-3 w-3 rounded-[4px] bg-accent/50" />
          <span className="h-3 w-3 rounded-[4px] bg-accent/75" />
          <span className="h-3 w-3 rounded-[4px] bg-accent" />
          <span>高</span>
        </div>
      </div>

      <div className="overflow-x-auto pb-1">
        <div className="min-w-[540px] space-y-1.5">
          {/* 小时刻度头 */}
          <div className="grid grid-cols-[72px_repeat(24,minmax(0,1fr))] items-center gap-1">
            <span />
            {HOURS.map((hour) => (
              <div
                key={hour}
                className="text-center text-[10px] tabular-nums text-ink-muted"
              >
                {hour % 3 === 0 ? `${String(hour).padStart(2, '0')}` : ''}
              </div>
            ))}
          </div>

          {/* 7 天矩阵行 */}
          {days.map((day) => {
            const shortDay = day.length >= 10 ? day.slice(5) : day;
            return (
              <div
                key={day}
                className="grid grid-cols-[72px_repeat(24,minmax(0,1fr))] items-center gap-1"
              >
                <div className="pr-2 text-right text-xs tabular-nums text-ink-secondary">
                  {shortDay}
                </div>
                {HOURS.map((hour) => {
                  const plays = cellMap.get(`${day}_${hour}`) ?? 0;
                  const isActive = hovered?.day === day && hovered?.hour === hour;
                  return (
                    <button
                      key={hour}
                      type="button"
                      onMouseEnter={() => setHovered({ day, hour, plays })}
                      onFocus={() => setHovered({ day, hour, plays })}
                      onMouseLeave={() => setHovered(null)}
                      title={`${day} ${String(hour).padStart(2, '0')}:00 · ${plays} 次播放`}
                      className={`h-5 w-full cursor-pointer rounded-[5px] border transition-transform ${getCellStyle(
                        plays
                      )} ${isActive ? 'scale-110 ring-2 ring-accent/50' : ''}`}
                      aria-label={`${day} ${hour} 时，${plays} 次播放`}
                    />
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
