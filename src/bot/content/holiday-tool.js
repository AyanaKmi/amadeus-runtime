import { holidayOn, upcomingHoliday } from './holidays.js';

// Same registered executor for model tools and the fixed QQ command binding.
export async function executeHolidayQuery(ctx, args) {
  const today = holidayOn(new Date());
  const days = args.days != null ? Math.max(0, Number(args.days) || 0) : 7;
  const upcoming = upcomingHoliday(days);
  const out = {
    today: today ? { name:today.name, greeting:today.greeting, type:today.type } : null,
    upcoming: upcoming ? { name:upcoming.name, date:upcoming.date, daysAway:upcoming.daysAway, greeting:upcoming.greeting } : null
  };
  const note = today ? `今天是${today.name}！可以自然地送上祝福（参考：${today.greeting}）。`
    : upcoming ? upcoming.daysAway === 0 ? `今天是${upcoming.name}。` : `今天不是节日。最近的是 ${upcoming.daysAway} 天后的${upcoming.name}（${upcoming.date}）。`
    : `今天不是节日，未来 ${days} 天内也没有常见节日。`;
  return {content:JSON.stringify({...out,note},null,1)};
}
