import { Redis } from "@upstash/redis";
import type {
  Artifact,
  Assumption,
  DayTotals,
  Meal,
  MealType,
  PlaceList,
  PlaceListSummary,
  UserProfile,
} from "./types";

// Read-only view into the SAME Upstash Redis the Flue agent writes to.
// Key schema mirrors .flue/lib/redis.ts: `t:{tenantId}:...`.

let _redis: Redis | null = null;
const redis = (): Redis => {
  if (!_redis) _redis = Redis.fromEnv();
  return _redis;
};

const k = (tenantId: string, ...parts: string[]): string =>
  `t:${tenantId}:${parts.join(":")}`;

const parseStringArray = (raw: string | undefined): string[] | undefined => {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : undefined;
  } catch {
    return undefined;
  }
};

function rowToMeal(id: string, r: Record<string, string>): Meal {
  return {
    id,
    text: r.text ?? "",
    kcal: Number(r.kcal ?? 0),
    protein_g: Number(r.protein_g ?? 0),
    carb_g: Number(r.carb_g ?? 0),
    fat_g: Number(r.fat_g ?? 0),
    meal_type: (r.meal_type as MealType) || undefined,
    logged_at: r.logged_at ?? "",
    feedback_sentiment:
      (r.feedback_sentiment as Meal["feedback_sentiment"]) || undefined,
    feedback_note: r.feedback_note || undefined,
  };
}

/** All meals for a tenant within [fromTs, toTs] (ms epoch), newest first. */
export async function getMealsInRange(
  tenantId: string,
  fromTs: number,
  toTs: number,
): Promise<Meal[]> {
  const ids = (await redis().zrange(k(tenantId, "meals"), fromTs, toTs, {
    byScore: true,
  })) as string[];
  if (ids.length === 0) return [];
  const pipe = redis().pipeline();
  for (const id of ids) pipe.hgetall(k(tenantId, "meal", id));
  const rows = await pipe.exec<(Record<string, string> | null)[]>();
  const meals: Meal[] = [];
  ids.forEach((id, i) => {
    const r = rows[i];
    if (r && Object.keys(r).length > 0) meals.push(rowToMeal(id, r));
  });
  meals.sort((a, b) => b.logged_at.localeCompare(a.logged_at));
  return meals;
}

/** Daily totals for a set of dates (YYYY-MM-DD). Missing days omitted. */
export async function getDayTotals(
  tenantId: string,
  dates: string[],
): Promise<Map<string, DayTotals>> {
  const out = new Map<string, DayTotals>();
  if (dates.length === 0) return out;
  const pipe = redis().pipeline();
  for (const d of dates) pipe.hgetall(k(tenantId, "day", d));
  const rows = await pipe.exec<(Record<string, string> | null)[]>();
  dates.forEach((d, i) => {
    const r = rows[i];
    if (r && Object.keys(r).length > 0) {
      out.set(d, {
        date: d,
        kcal: Number(r.kcal ?? 0),
        protein_g: Number(r.protein_g ?? 0),
        carb_g: Number(r.carb_g ?? 0),
        fat_g: Number(r.fat_g ?? 0),
        meal_count: Number(r.meal_count ?? 0),
      });
    }
  });
  return out;
}

/** Consume a one-time login token minted by the bot. Returns the tenant id
 * (telegram id) and deletes the token, or null if missing/expired. */
export async function consumeLoginToken(token: string): Promise<string | null> {
  if (!/^[a-f0-9]{16,64}$/.test(token)) return null;
  const key = `login:${token}`;
  const tenantId = await redis().get<string>(key);
  if (!tenantId) return null;
  await redis().del(key);
  return String(tenantId);
}

export async function getProfile(tenantId: string): Promise<UserProfile> {
  const r =
    (await redis().hgetall<Record<string, string>>(k(tenantId, "profile"))) ??
    {};
  const p: UserProfile = {};
  if (r.name) p.name = r.name;
  if (r.age) p.age = Number(r.age);
  if (r.sex) p.sex = r.sex as UserProfile["sex"];
  if (r.height_cm) p.height_cm = Number(r.height_cm);
  if (r.weight_kg) p.weight_kg = Number(r.weight_kg);
  if (r.activity_level)
    p.activity_level = r.activity_level as UserProfile["activity_level"];
  if (r.daily_kcal_goal) p.daily_kcal_goal = Number(r.daily_kcal_goal);
  p.dietary_preferences = parseStringArray(r.dietary_preferences);
  p.allergies = parseStringArray(r.allergies);
  p.likes = parseStringArray(r.likes);
  p.dislikes = parseStringArray(r.dislikes);
  if (r.onboarded_at) p.onboarded_at = r.onboarded_at;
  return p;
}

const ACTIVITY_FACTORS = {
  sedentary: 1.2,
  light: 1.375,
  moderate: 1.55,
  active: 1.725,
  very_active: 1.9,
} as const;

/** Mirrors the agent's computeKcalGoal (Mifflin-St Jeor + activity). */
export function computeKcalGoal(p: UserProfile): number | undefined {
  if (p.daily_kcal_goal && p.daily_kcal_goal > 0) return p.daily_kcal_goal;
  if (
    p.age === undefined ||
    p.sex === undefined ||
    p.height_cm === undefined ||
    p.weight_kg === undefined
  )
    return undefined;
  const base = 10 * p.weight_kg + 6.25 * p.height_cm - 5 * p.age;
  const bmr =
    p.sex === "male" ? base + 5 : p.sex === "female" ? base - 161 : base - 78;
  const factor = p.activity_level ? ACTIVITY_FACTORS[p.activity_level] : 1.4;
  return Math.round(bmr * factor);
}

export async function getActiveAssumptions(
  tenantId: string,
  limit = 20,
): Promise<Assumption[]> {
  const ids = (await redis().zrange(k(tenantId, "assumptions"), 0, limit - 1, {
    rev: true,
  })) as string[];
  if (ids.length === 0) return [];
  const pipe = redis().pipeline();
  for (const id of ids) pipe.hgetall(k(tenantId, "assumption", id));
  const rows = await pipe.exec<(Record<string, string> | null)[]>();
  const out: Assumption[] = [];
  ids.forEach((id, i) => {
    const r = rows[i];
    if (r && Object.keys(r).length > 0 && r.status !== "rejected") {
      out.push({
        id,
        text: r.text ?? "",
        confidence: (r.confidence as Assumption["confidence"]) ?? "medium",
        status: (r.status as Assumption["status"]) ?? "active",
        noted_at: r.noted_at ?? "",
      });
    }
  });
  return out;
}

// ── Place lists ─────────────────────────────────────────────────────────────
// One JSON value per list (t:{tenant}:placelist:{id}) plus an index hash of
// summaries (t:{tenant}:placelists), as written by .flue/lib/placeLists.ts.

/** Upstash JSON-decodes stored values; tolerate a raw string too. */
const decode = <T>(v: unknown): T | null =>
  v === null || v === undefined ? null : typeof v === "string" ? (JSON.parse(v) as T) : (v as T);

export async function getPlaceListSummaries(tenantId: string): Promise<PlaceListSummary[]> {
  const raw = (await redis().hgetall<Record<string, unknown>>(k(tenantId, "placelists"))) ?? {};
  return Object.values(raw)
    .map((v) => decode<PlaceListSummary>(v))
    .filter((s): s is PlaceListSummary => s !== null)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

export async function getPlaceList(tenantId: string, id: string): Promise<PlaceList | null> {
  if (!/^[a-f0-9]{12}$/.test(id)) return null;
  return decode<PlaceList>(await redis().get(k(tenantId, "placelist", id)));
}

// ── Published pages and maps ───────────────────────────────────────────────

export async function getArtifacts(tenantId: string, limit = 100): Promise<Artifact[]> {
  const ids = (await redis().zrange(k(tenantId, "artifacts"), 0, limit - 1, { rev: true })) as string[];
  if (ids.length === 0) return [];
  const pipe = redis().pipeline();
  for (const id of ids) pipe.hgetall(k(tenantId, "artifact", id));
  const rows = await pipe.exec<(Record<string, string> | null)[]>();
  const out: Artifact[] = [];
  ids.forEach((id, i) => {
    const r = rows[i];
    if (!r || !r.url || (r.kind !== "page" && r.kind !== "map")) return;
    out.push({
      id,
      kind: r.kind,
      title: String(r.title ?? "Untitled"),
      url: String(r.url),
      created_at: String(r.created_at ?? ""),
      updated_at: String(r.updated_at ?? r.created_at ?? ""),
    });
  });
  return out;
}

// ── You: notes, reminders, linked chats, decisions, export ────────────────

export type SavedNote = {
  path: string;
  kind: "memory" | "preferences" | "needs";
  title: string;
  body: string;
};

/** Mirrors .flue/lib/notebook.ts — path `preferences/voice` is hash `note:preferences:voice`. */
export async function listNotes(tenantId: string): Promise<SavedNote[]> {
  const paths = ((await redis().zrange(k(tenantId, "notes"), 0, -1, { rev: true })) ?? []).map(String);
  if (paths.length === 0) return [];
  const pipe = redis().pipeline();
  for (const path of paths) pipe.hgetall(k(tenantId, "note", path.replace("/", ":")));
  const rows = (await pipe.exec()) as (Record<string, string> | null)[];
  const out: SavedNote[] = [];
  paths.forEach((path, i) => {
    const r = rows[i];
    if (!r?.body) return;
    const kind = path.startsWith("needs/") ? "needs" : path.startsWith("memory/") ? "memory" : "preferences";
    out.push({ path, kind, title: String(r.title || path), body: String(r.body) });
  });
  return out;
}

export type SavedReminder = { id: string; label: string; message: string };

/** Mirrors .flue/lib/schedules.ts. */
export async function listReminders(tenantId: string): Promise<SavedReminder[]> {
  const ids = ((await redis().zrange(k(tenantId, "jobs"), 0, -1, { rev: true })) ?? []).map(String);
  if (ids.length === 0) return [];
  const pipe = redis().pipeline();
  for (const id of ids) pipe.hgetall(k(tenantId, "job", id));
  const rows = (await pipe.exec()) as (Record<string, string> | null)[];
  const out: SavedReminder[] = [];
  ids.forEach((id, i) => {
    const r = rows[i];
    if (!r?.message || !r.label) return;
    out.push({ id, label: String(r.label), message: String(r.message) });
  });
  return out;
}

// ── You: linked chats, decisions on what Sezar learned, export ────────────

/** The iMessage number linked from Telegram (/link), if any. */
export async function getLinkedPhone(tenantId: string): Promise<string | null> {
  const v = await redis().get<string | number>(k(tenantId, "phone"));
  return v === null || v === undefined ? null : String(v);
}

/** Drop the link both ways (mirrors .flue/lib/identity.ts unlinkPhone). */
export async function unlinkPhone(tenantId: string): Promise<void> {
  const phone = await getLinkedPhone(tenantId);
  if (!phone) return;
  // Numbers are keyed by E.164, Apple ID emails by handle (.flue/lib/identity.ts).
  const aliasKey = phone.includes("@") ? `ident:handle:${phone.toLowerCase()}` : `ident:phone:${phone}`;
  const owner = await redis().get<string | number>(aliasKey);
  const pipe = redis().pipeline();
  pipe.del(k(tenantId, "phone"));
  if (owner !== null && String(owner) === tenantId) pipe.del(aliasKey);
  await pipe.exec();
}

/** The user's verdict on something Sezar inferred. Rejected ones stop riding in its context. */
export async function setAssumptionStatus(
  tenantId: string,
  id: string,
  status: "confirmed" | "rejected",
): Promise<boolean> {
  if (!/^[a-f0-9]{8}$/.test(id)) return false;
  const key = k(tenantId, "assumption", id);
  const existing = await redis().hgetall<Record<string, string>>(key);
  if (!existing || Object.keys(existing).length === 0) return false;
  await redis().hset(key, { status, updated_at: new Date().toISOString() });
  return true;
}

const isTenantSessionKey = (key: string, tenantId: string): boolean => {
  try {
    const parts = JSON.parse(key.slice("flue:sess:agent-session:".length)) as unknown;
    return Array.isArray(parts) && parts[0] === tenantId;
  } catch {
    return false;
  }
};

/** Everything stored for a tenant, key by key (GDPR access / portability). */
export async function exportTenantData(tenantId: string): Promise<Record<string, unknown>> {
  const keys: string[] = [];
  const sweep = async (match: string, keep: (key: string) => boolean = () => true) => {
    let cursor = "0";
    do {
      const [next, batch] = await redis().scan(cursor, { match, count: 500 });
      cursor = String(next);
      for (const key of batch as string[]) if (keep(key)) keys.push(key);
    } while (cursor !== "0");
  };
  await sweep(`t:${tenantId}:*`);
  await sweep("flue:sess:agent-session:*", (key) => isTenantSessionKey(key, tenantId));
  keys.sort();

  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const type = await redis().type(key);
    out[key] =
      type === "hash"
        ? await redis().hgetall(key)
        : type === "zset"
          ? await redis().zrange(key, 0, -1, { withScores: true })
          : type === "list"
            ? await redis().lrange(key, 0, -1)
            : type === "set"
              ? await redis().smembers(key)
              : await redis().get(key);
  }
  return out;
}
