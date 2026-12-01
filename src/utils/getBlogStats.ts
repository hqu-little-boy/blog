import { execSync } from "node:child_process";
import type { CollectionEntry } from "astro:content";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";
import config from "@/config";
import { getPostUrl } from "./getPostPaths";
import { postFilter } from "./postFilter";
import { slugifyStr } from "./slugify";

dayjs.extend(utc);
dayjs.extend(timezone);

export type ActivityLevel = 0 | 1 | 2 | 3 | 4;

export interface HeatmapCell {
  dateKey: string;
  month: number; // 0..11
  dayOfMonth: number;
  weekday: number; // 0 (Sun) .. 6 (Sat)
  isFuture: boolean;
  commitCount: number;
  commitLevel: ActivityLevel;
  postCount: number;
  postLevel: ActivityLevel;
}

export interface MonthLabel {
  weekIndex: number;
  month: number; // 0..11
  year: number;
}

export interface PostActivityEntry {
  title: string;
  url: string;
  kind: "publish" | "update";
  chars: number;
}

export interface CommitActivityEntry {
  hash: string;
  subject: string;
  time: string;
}

export interface DayDetail {
  dateKey: string;
  posts: PostActivityEntry[];
  commits: CommitActivityEntry[];
}

export interface ModeSummary {
  total: number;
  yearTotal: number;
  activeDays: number;
  yearActiveDays: number;
  currentStreak: number;
  longestStreak: number;
  maxDayCount: number;
  maxDayDate: string | null;
}

export interface TagStat {
  tag: string;
  tagName: string;
  count: number;
  percentOfPosts: number;
}

export interface WeekdayStat {
  /** 1 = Monday .. 7 = Sunday */
  isoWeekday: number;
  postCount: number;
  commitCount: number;
}

export interface DaypartStat {
  key: "morning" | "afternoon" | "evening" | "night";
  postCount: number;
  commitCount: number;
}

export interface BlogStats {
  timezone: string;
  todayKey: string;
  hasGitHistory: boolean;
  totalPosts: number;
  totalUpdates: number;
  totalTags: number;
  totalChars: number;
  avgCharsPerPost: number;
  totalReadingMinutes: number;
  earliestDateKey: string | null;
  latestDateKey: string | null;
  longestPost: {
    title: string;
    url: string;
    chars: number;
  } | null;
  commitSummary: ModeSummary;
  postSummary: ModeSummary;
  weeks: HeatmapCell[][];
  monthLabels: MonthLabel[];
  dayDetails: Record<string, DayDetail>;
  recentActiveDays: DayDetail[];
  topTags: TagStat[];
  weekdayStats: WeekdayStat[];
  daypartStats: DaypartStat[];
}

interface RawCommit {
  hash: string;
  iso: string;
  subject: string;
}

function readGitCommits(): RawCommit[] {
  try {
    const raw = execSync('git log --format="%h%x09%cI%x09%s"', {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 10 * 1024 * 1024,
    }).trim();

    if (!raw) return [];

    const commits: RawCommit[] = [];
    for (const line of raw.split("\n")) {
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const [hash, iso, ...rest] = parts;
      const subject = rest.join("\t").trim();
      if (hash && iso) {
        commits.push({ hash: hash.trim(), iso: iso.trim(), subject });
      }
    }
    return commits;
  } catch {
    return [];
  }
}

function countProseChars(body: string | undefined): number {
  if (!body) return 0;
  const cleaned = body
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]*`/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, "");
  return cleaned.length;
}

function buildThresholds(counts: number[]): [number, number, number] {
  const positive = counts.filter(c => c > 0).sort((a, b) => a - b);
  if (positive.length === 0) return [1, 2, 3];

  const max = positive[positive.length - 1];
  if (max <= 4) return [1, 2, 3];

  const q25 = positive[Math.floor((positive.length - 1) * 0.25)];
  const q50 = positive[Math.floor((positive.length - 1) * 0.5)];
  const q75 = positive[Math.floor((positive.length - 1) * 0.75)];

  const t1 = Math.max(1, q25);
  const t2 = Math.max(t1 + 1, q50);
  const t3 = Math.max(t2 + 1, q75);

  if (t3 >= max) {
    const p1 = Math.max(1, Math.round(max * 0.25));
    const p2 = Math.max(p1 + 1, Math.round(max * 0.5));
    const p3 = Math.max(p2 + 1, Math.round(max * 0.75));
    return [p1, p2, p3];
  }

  return [t1, t2, t3];
}

function toLevel(
  count: number,
  thresholds: [number, number, number]
): ActivityLevel {
  if (count <= 0) return 0;
  if (count <= thresholds[0]) return 1;
  if (count <= thresholds[1]) return 2;
  if (count <= thresholds[2]) return 3;
  return 4;
}

function computeStreaks(
  activeDateKeys: string[],
  referenceDateKey: string,
  tz: string
): { currentStreak: number; longestStreak: number } {
  if (activeDateKeys.length === 0) {
    return { currentStreak: 0, longestStreak: 0 };
  }

  const sorted = [...new Set(activeDateKeys)].sort();
  let longestStreak = 1;
  let running = 1;

  for (let i = 1; i < sorted.length; i++) {
    const prev = dayjs.tz(sorted[i - 1], tz);
    const curr = dayjs.tz(sorted[i], tz);
    if (curr.diff(prev, "day") === 1) {
      running += 1;
      if (running > longestStreak) longestStreak = running;
    } else {
      running = 1;
    }
  }

  const activeSet = new Set(sorted);
  const ref = dayjs.tz(referenceDateKey, tz);
  const yesterdayKey = ref.subtract(1, "day").format("YYYY-MM-DD");

  let cursor: dayjs.Dayjs | null = null;
  if (activeSet.has(referenceDateKey)) {
    cursor = ref;
  } else if (activeSet.has(yesterdayKey)) {
    cursor = ref.subtract(1, "day");
  }

  let currentStreak = 0;
  while (cursor && activeSet.has(cursor.format("YYYY-MM-DD"))) {
    currentStreak += 1;
    cursor = cursor.subtract(1, "day");
  }

  return { currentStreak, longestStreak };
}

function summarizeCounts(
  countByDate: Map<string, number>,
  windowStartKey: string,
  windowEndKey: string,
  tz: string
): ModeSummary {
  const entries = [...countByDate.entries()].filter(([, v]) => v > 0);
  let total = 0;
  let yearTotal = 0;
  let yearActiveDays = 0;
  let maxDayCount = 0;
  let maxDayDate: string | null = null;

  for (const [dateKey, count] of entries) {
    total += count;
    if (dateKey >= windowStartKey && dateKey <= windowEndKey) {
      yearTotal += count;
      yearActiveDays += 1;
    }
    if (
      count > maxDayCount ||
      (count === maxDayCount && (!maxDayDate || dateKey > maxDayDate))
    ) {
      maxDayCount = count;
      maxDayDate = dateKey;
    }
  }

  const { currentStreak, longestStreak } = computeStreaks(
    entries.map(([k]) => k),
    windowEndKey,
    tz
  );

  return {
    total,
    yearTotal,
    activeDays: entries.length,
    yearActiveDays,
    currentStreak,
    longestStreak,
    maxDayCount,
    maxDayDate,
  };
}

function getDaypartKey(hour: number): DaypartStat["key"] {
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 18) return "afternoon";
  if (hour >= 18 && hour < 23) return "evening";
  return "night";
}

function toIsoWeekday(d: dayjs.Dayjs): number {
  const day = d.day(); // 0=Sun..6=Sat
  return day === 0 ? 7 : day; // 1=Mon..7=Sun
}

export function getBlogStats(
  rawPosts: CollectionEntry<"posts">[],
  locale: string
): BlogStats {
  const tz = config.site.timezone || "UTC";
  const posts = rawPosts.filter(postFilter);

  const commitCountByDate = new Map<string, number>();
  const postCountByDate = new Map<string, number>();
  const dayDetailsMap = new Map<string, DayDetail>();

  const ensureDayDetail = (dateKey: string): DayDetail => {
    let existing = dayDetailsMap.get(dateKey);
    if (!existing) {
      existing = { dateKey, posts: [], commits: [] };
      dayDetailsMap.set(dateKey, existing);
    }
    return existing;
  };

  const weekdayPostCounts = new Array<number>(7).fill(0);
  const weekdayCommitCounts = new Array<number>(7).fill(0);

  const daypartPostCounts: Record<DaypartStat["key"], number> = {
    morning: 0,
    afternoon: 0,
    evening: 0,
    night: 0,
  };
  const daypartCommitCounts: Record<DaypartStat["key"], number> = {
    morning: 0,
    afternoon: 0,
    evening: 0,
    night: 0,
  };

  // 1. Aggregate git commits
  const rawCommits = readGitCommits();
  const hasGitHistory = rawCommits.length > 1;

  for (const c of rawCommits) {
    const dt = dayjs(c.iso).tz(tz);
    if (!dt.isValid()) continue;
    const dateKey = dt.format("YYYY-MM-DD");
    commitCountByDate.set(dateKey, (commitCountByDate.get(dateKey) ?? 0) + 1);

    const detail = ensureDayDetail(dateKey);
    detail.commits.push({
      hash: c.hash,
      subject: c.subject,
      time: dt.format("HH:mm"),
    });

    weekdayCommitCounts[toIsoWeekday(dt) - 1] += 1;
    daypartCommitCounts[getDaypartKey(dt.hour())] += 1;
  }

  // 2. Aggregate blog posts & tags
  let totalChars = 0;
  let totalUpdates = 0;
  let earliestDateKey: string | null = null;
  let latestDateKey: string | null = null;
  let longestPost: BlogStats["longestPost"] = null;

  const tagMap = new Map<
    string,
    { tag: string; tagName: string; count: number }
  >();

  for (const post of posts) {
    const postTz = post.data.timezone ?? tz;
    const pubDt = dayjs(post.data.pubDatetime).tz(postTz);
    const pubDateKey = pubDt.format("YYYY-MM-DD");
    const postUrl = getPostUrl(post.id, post.filePath, locale);
    const chars = countProseChars(post.body);

    totalChars += chars;
    if (!longestPost || chars > longestPost.chars) {
      longestPost = { title: post.data.title, url: postUrl, chars };
    }

    if (!earliestDateKey || pubDateKey < earliestDateKey) {
      earliestDateKey = pubDateKey;
    }
    if (!latestDateKey || pubDateKey > latestDateKey) {
      latestDateKey = pubDateKey;
    }

    postCountByDate.set(pubDateKey, (postCountByDate.get(pubDateKey) ?? 0) + 1);
    ensureDayDetail(pubDateKey).posts.push({
      title: post.data.title,
      url: postUrl,
      kind: "publish",
      chars,
    });

    weekdayPostCounts[toIsoWeekday(pubDt) - 1] += 1;
    daypartPostCounts[getDaypartKey(pubDt.hour())] += 1;

    if (
      post.data.modDatetime &&
      post.data.modDatetime > post.data.pubDatetime
    ) {
      const modDt = dayjs(post.data.modDatetime).tz(postTz);
      const modDateKey = modDt.format("YYYY-MM-DD");
      if (modDateKey !== pubDateKey) {
        totalUpdates += 1;
        postCountByDate.set(
          modDateKey,
          (postCountByDate.get(modDateKey) ?? 0) + 1
        );
        ensureDayDetail(modDateKey).posts.push({
          title: post.data.title,
          url: postUrl,
          kind: "update",
          chars,
        });
        if (!latestDateKey || modDateKey > latestDateKey) {
          latestDateKey = modDateKey;
        }
      }
    }

    const seenSlugs = new Set<string>();
    for (const tagName of post.data.tags) {
      const slug = slugifyStr(tagName);
      if (seenSlugs.has(slug)) continue;
      seenSlugs.add(slug);
      const prev = tagMap.get(slug);
      if (prev) {
        prev.count += 1;
      } else {
        tagMap.set(slug, { tag: slug, tagName, count: 1 });
      }
    }
  }

  // 3. Determine calendar end date & 53-week rolling grid
  const todayDt = dayjs().tz(tz).startOf("day");
  let endDt = todayDt;
  if (latestDateKey) {
    const latestDt = dayjs.tz(latestDateKey, tz).startOf("day");
    if (latestDt.isAfter(endDt, "day")) {
      endDt = latestDt;
    }
  }
  const todayKey = endDt.format("YYYY-MM-DD");

  // Align grid so each column is Sun (0) .. Sat (6), covering 53 weeks
  const endWeekSaturday = endDt.day(6).startOf("day");
  const startDt = endWeekSaturday.subtract(53 * 7 - 1, "day");
  const windowStartKey = startDt.format("YYYY-MM-DD");

  const commitThresholds = buildThresholds([...commitCountByDate.values()]);
  const postThresholds = buildThresholds([...postCountByDate.values()]);

  const weeks: HeatmapCell[][] = [];
  const monthLabels: MonthLabel[] = [];
  let prevLabeledMonth = -1;

  for (let w = 0; w < 53; w++) {
    const weekCells: HeatmapCell[] = [];
    for (let d = 0; d < 7; d++) {
      const cellDt = startDt.add(w * 7 + d, "day");
      const dateKey = cellDt.format("YYYY-MM-DD");
      const isFuture = cellDt.isAfter(endDt, "day");
      const commitCount = isFuture ? 0 : (commitCountByDate.get(dateKey) ?? 0);
      const postCount = isFuture ? 0 : (postCountByDate.get(dateKey) ?? 0);

      weekCells.push({
        dateKey,
        month: cellDt.month(),
        dayOfMonth: cellDt.date(),
        weekday: d,
        isFuture,
        commitCount,
        commitLevel: toLevel(commitCount, commitThresholds),
        postCount,
        postLevel: toLevel(postCount, postThresholds),
      });
    }

    // Label month on the first week where a day belongs to a new month (preferring day 1..7)
    const firstNonFuture = weekCells.find(c => !c.isFuture);
    const monthStartCell =
      weekCells.find(c => !c.isFuture && c.dayOfMonth <= 7) ?? firstNonFuture;
    if (monthStartCell && monthStartCell.month !== prevLabeledMonth) {
      // Avoid crowding at week 0 if month changes at week 1
      const lastLabel = monthLabels[monthLabels.length - 1];
      if (lastLabel && w - lastLabel.weekIndex < 3) {
        monthLabels[monthLabels.length - 1] = {
          weekIndex: w,
          month: monthStartCell.month,
          year: dayjs.tz(monthStartCell.dateKey, tz).year(),
        };
      } else {
        monthLabels.push({
          weekIndex: w,
          month: monthStartCell.month,
          year: dayjs.tz(monthStartCell.dateKey, tz).year(),
        });
      }
      prevLabeledMonth = monthStartCell.month;
    }

    weeks.push(weekCells);
  }

  // 4. Summaries & distributions
  const commitSummary = summarizeCounts(
    commitCountByDate,
    windowStartKey,
    todayKey,
    tz
  );
  const postSummary = summarizeCounts(
    postCountByDate,
    windowStartKey,
    todayKey,
    tz
  );

  const dayDetails: Record<string, DayDetail> = {};
  const sortedActiveDays: DayDetail[] = [];
  for (const [k, v] of [...dayDetailsMap.entries()].sort((a, b) =>
    b[0].localeCompare(a[0])
  )) {
    dayDetails[k] = v;
    sortedActiveDays.push(v);
  }

  const topTags: TagStat[] = [...tagMap.values()]
    .sort((a, b) => b.count - a.count || a.tagName.localeCompare(b.tagName))
    .slice(0, 10)
    .map(item => ({
      ...item,
      percentOfPosts:
        posts.length > 0 ? Math.round((item.count / posts.length) * 100) : 0,
    }));

  const weekdayStats: WeekdayStat[] = Array.from({ length: 7 }, (_, i) => ({
    isoWeekday: i + 1,
    postCount: weekdayPostCounts[i],
    commitCount: weekdayCommitCounts[i],
  }));

  const daypartStats: DaypartStat[] = (
    ["morning", "afternoon", "evening", "night"] as const
  ).map(key => ({
    key,
    postCount: daypartPostCounts[key],
    commitCount: daypartCommitCounts[key],
  }));

  const avgCharsPerPost =
    posts.length > 0 ? Math.round(totalChars / posts.length) : 0;
  // ~400 Chinese characters per minute reading speed
  const totalReadingMinutes = Math.max(1, Math.round(totalChars / 400));

  return {
    timezone: tz,
    todayKey,
    hasGitHistory,
    totalPosts: posts.length,
    totalUpdates,
    totalTags: tagMap.size,
    totalChars,
    avgCharsPerPost,
    totalReadingMinutes,
    earliestDateKey,
    latestDateKey,
    longestPost,
    commitSummary,
    postSummary,
    weeks,
    monthLabels,
    dayDetails,
    recentActiveDays: sortedActiveDays.slice(0, 6),
    topTags,
    weekdayStats,
    daypartStats,
  };
}
