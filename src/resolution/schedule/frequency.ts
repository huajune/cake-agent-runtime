/** 周期排班按平均每周出勤比较。按月配置保留原周期展示，平均换算仅用于比较。 */
export function averageWeeklyDays(workDays: number, cycleDays: number): number {
  return Math.min(7, Math.round((7 * workDays * 100) / cycleDays) / 100);
}

export function monthlyToWeeklyDays(monthlyDays: number): number {
  return averageWeeklyDays(monthlyDays, 30);
}
