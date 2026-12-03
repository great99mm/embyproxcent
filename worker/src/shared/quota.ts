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
      `UPDATE nodes SET cycle_start=?,used_bytes_cycle=0,status=CASE WHEN last_heartbeat_at>=? THEN 'online' ELSE 'offline' END
        WHERE id=? AND quota_reset_day=? AND cycle_start<?`,
      boundary,
      time - 90,
      id,
      day,
      boundary,
    ),
  ];
}
