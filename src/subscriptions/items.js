// 本地资料（content_items）的只读统计。
//
// 为什么单独一层：存储只负责"原样保留"，统计口径（整局/单枪、时间窗）要能被
// CLI、聊天工具和后续增量更新复用，不能散落在每个调用方。
//
// BF6 的口径与本域文档 §6.4 一致：
//   - overview = 整局（含副武器/配备）；
//   - weapons[] = 单枪；
//   - KPM 的分母不同，不能混算。

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function rate(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

function percent(value) {
  return value === null ? null : Math.round(value * 1000) / 10;
}

function isoOf(value) {
  const ms = Date.parse(String(value ?? ''));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** BF6 空对局：0 分钟且击杀/死亡/伤害/射击全为 0；XP 不算有效统计（汇总伪对局会带 XP）。 */
export function isMeaningfulBf6MatchData(data = {}) {
  const overview = data?.overview ?? {};
  if (number(overview.secondsPlayed) > 0) return true;
  return ['kills', 'deaths', 'damage', 'shotsFired', 'shotsHit']
    .some(key => number(overview[key]) > 0);
}

/** 只保留有时间窗内的条目；没有发布时间的条目在给了 since 时直接排除。 */
export function filterItemsBySince(items, since = null) {
  const cutoff = isoOf(since);
  if (!cutoff) return [...items];
  return items.filter(item => {
    const at = isoOf(item.publishedAt ?? item.updatedAt ?? item.lastSeenAt);
    return at ? at >= cutoff : false;
  });
}

/**
 * 汇总 BF6 战报条目。
 *
 * @param {Array} items  store.listItems({ withData: true }) 的结果
 * @param {{ weapon?: string, since?: string }} options
 *   weapon：只看该武器作为"主武器"（该局击杀最高的枪）的场次；
 *   since：按 publishedAt（对局时间）过滤，ISO 或可解析日期。
 */
export function summarizeMatchItems(items = [], { weapon = '', since = null } = {}) {
  const wanted = String(weapon ?? '').trim().toLowerCase();
  const list = filterItemsBySince(
    (Array.isArray(items) ? items : []).filter(item =>
      item?.kind === 'match' && item?.data?.overview && isMeaningfulBf6MatchData(item.data)),
    since
  );

  const overview = {
    matches: 0, kills: 0, deaths: 0, wins: 0, loses: 0,
    shotsFired: 0, shotsHit: 0, headshotKills: 0, secondsPlayed: 0,
    // 爆头字段不是每场都有（旧对局常为 0）；单独记样本，避免把"缺数据"算成"0 爆头"。
    headshotMatches: 0, headshotSampleKills: 0
  };
  const weapons = new Map();
  const matches = [];

  for (const item of list) {
    const data = item.data ?? {};
    const ov = data.overview ?? {};
    const guns = Array.isArray(data.weapons) ? data.weapons : [];
    const top = [...guns]
      .filter(gun => number(gun?.kills) > 0)
      .sort((a, b) => number(b.kills) - number(a.kills))[0] ?? null;
    if (wanted && String(top?.name ?? '').trim().toLowerCase() !== wanted) continue;

    overview.matches += 1;
    overview.kills += number(ov.kills);
    overview.deaths += number(ov.deaths);
    overview.wins += number(ov.wins);
    overview.loses += number(ov.loses);
    overview.shotsFired += number(ov.shotsFired);
    overview.shotsHit += number(ov.shotsHit);
    overview.secondsPlayed += number(ov.secondsPlayed);
    const headshotKills = number(ov.headshotKills) || number(ov.headshots);
    if (headshotKills > 0) {
      overview.headshotKills += headshotKills;
      overview.headshotMatches += 1;
      overview.headshotSampleKills += number(ov.kills);
    }

    for (const gun of guns) {
      const name = String(gun?.name ?? '').trim();
      if (!name) continue;
      const entry = weapons.get(name) ?? {
        name, matches: 0, kills: 0, headshotKills: 0, shotsFired: 0, shotsHit: 0, timeEquipped: 0
      };
      entry.matches += 1;
      entry.kills += number(gun.kills);
      entry.headshotKills += number(gun.headshotKills);
      entry.shotsFired += number(gun.shotsFired);
      entry.shotsHit += number(gun.shotsHit);
      entry.timeEquipped += number(gun.timeEquipped);
      weapons.set(name, entry);
    }

    matches.push({
      key: item.key,
      playedAt: item.publishedAt ? isoOf(item.publishedAt) : null,
      map: String((data.maps ?? []).find(map => map?.name && String(map.id) !== 'lvlmp')?.name ?? ''),
      mode: String((data.gameModes ?? []).find(mode => mode?.name && String(mode.id) !== 'gm_official')?.name ?? ''),
      kills: number(ov.kills),
      deaths: number(ov.deaths),
      topWeapon: top?.name ?? ''
    });
  }

  const painter = value => ({ value, percent: percent(value) });
  const weaponRows = [...weapons.values()]
    .map(entry => ({
      ...entry,
      accuracy: painter(rate(entry.shotsHit, entry.shotsFired)),
      headshotRate: painter(rate(entry.headshotKills, entry.kills)),
      killsPerMinute: entry.timeEquipped > 0 ? Math.round((entry.kills / (entry.timeEquipped / 60)) * 100) / 100 : null
    }))
    .sort((a, b) => b.kills - a.kills);

  return {
    matches: overview.matches,
    range: matches.length
      ? {
        from: matches.map(m => m.playedAt).filter(Boolean).sort()[0] ?? null,
        to: matches.map(m => m.playedAt).filter(Boolean).sort().at(-1) ?? null
      }
      : null,
    overview: {
      ...overview,
      killDeath: overview.deaths > 0 ? Math.round((overview.kills / overview.deaths) * 100) / 100 : null,
      accuracy: painter(rate(overview.shotsHit, overview.shotsFired)),
      headshotRate: painter(rate(overview.headshotKills, overview.headshotSampleKills)),
      headshotCoverage: {
        matches: overview.headshotMatches,
        totalMatches: overview.matches,
        kills: overview.headshotSampleKills
      },
      killsPerMinute: overview.secondsPlayed > 0
        ? Math.round((overview.kills / (overview.secondsPlayed / 60)) * 100) / 100 : null,
      timePlayedSeconds: overview.secondsPlayed
    },
    weapons: weaponRows,
    matchesList: matches.sort((a, b) => String(a.playedAt).localeCompare(String(b.playedAt)))
  };
}

/** 通用条目概览：类型计数 + 时间范围，用于新闻/补丁类订阅。 */
export function summarizeItems(items = []) {
  const list = Array.isArray(items) ? items : [];
  const byKind = {};
  const byAdapter = {};
  let first = null;
  let last = null;
  for (const item of list) {
    byKind[item.kind || 'item'] = (byKind[item.kind || 'item'] ?? 0) + 1;
    byAdapter[item.adapter || 'unknown'] = (byAdapter[item.adapter || 'unknown'] ?? 0) + 1;
    const at = isoOf(item.publishedAt ?? item.updatedAt ?? item.lastSeenAt);
    if (!at) continue;
    if (!first || at < first) first = at;
    if (!last || at > last) last = at;
  }
  return { total: list.length, byKind, byAdapter, first, last, revisions: list.filter(item => item.revision > 1).length };
}
