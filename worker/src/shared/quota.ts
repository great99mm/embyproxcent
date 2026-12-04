import {stmt} from './base';

// 重置按 UTC 月历计算，31 日账期在较短月份取最后一天。
export function cycleBoundary(day: number, time: number) {
  const date = new Date(time * 1000);
  const month = (m: number) =>
    Date.UTC(
      date.getUTCFullYear(),
      m,
      Math.min(day, new Date(Date.UTC(date.getUTCFullYear(), m + 1, 0)).getUTCDate()),
    ) / 1000;
  const current = month(date.getUTCMonth());
  return time >= current ? current : month(date.getUTCMonth() - 1);
}
export const dayBoundary = (time: number) => time - (time % 86400);

export function rollover(
  db: D1Database,
  id: string,
  day: number,
  cycleStart: number,
  time: number,
) {
  const boundary = cycleBoundary(day, time);
  if (cycleStart >= boundary) return [];
  // 归档与清零放入调用方的同一批事务。并发巡检和月初第一份心跳只会重置一次。
  return [
    stmt(
      db,
      'INSERT OR IGNORE INTO quota_history SELECT id,cycle_start,?,used_bytes_cycle FROM nodes WHERE id=? AND quota_reset_day=? AND cycle_start<?',
      boundary,
      id,
      day,
      boundary,
    ),
    stmt(
      db,
      `UPDATE nodes SET cycle_start=?,used_bytes_cycle=0,status=CASE
        WHEN daily_quota_bytes>0 AND day_start>=? AND used_bytes_today>=daily_quota_bytes*cutoff_pct/100.0 THEN 'exhausted'
        WHEN last_heartbeat_at>=? THEN 'online' ELSE 'offline' END
        WHERE id=? AND quota_reset_day=? AND cycle_start<?`,
      boundary,
      dayBoundary(time),
      time - 90,
      id,
      day,
      boundary,
    ),
  ];
}

// 每日 UTC 零点自动清零当日流量；若月配额未耗尽则自动解除日流量熔断。
export function dailyRollover(db: D1Database, id: string, dayStart: number, time: number) {
  const today = dayBoundary(time);
  if (dayStart >= today) return [];
  return [
    stmt(
      db,
      `UPDATE nodes SET day_start=?,used_bytes_today=0,status=CASE
        WHEN monthly_quota_bytes>0 AND used_bytes_cycle>=monthly_quota_bytes*cutoff_pct/100.0 THEN 'exhausted'
        WHEN last_heartbeat_at>=? THEN 'online' ELSE 'offline' END
        WHERE id=? AND day_start<?`,
      today,
      time - 90,
      id,
      today,
    ),
  ];
}
